import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type {
  ClaudeUsageEstimate,
  QuotaCalibrationSample,
  RemoteClaudeState,
  SavedClaudeAccount,
  UsageCalibrationSnapshot,
} from './types.ts';

export type PlanBucket = 'free' | 'pro';

const MAX_STORED_SAMPLES = 30;
const MIN_VALID_WEIGHTED_SAMPLE = 3_500;
const PENDING_CLEAN_TTL_MS = 45_000;

export const DEFAULT_QUOTA_WEIGHTED_LIMIT: Record<PlanBucket, number> = {
  free: 120_000,
  pro: 450_000,
};

interface PersistedCalibrationFile {
  version: 1;
  updatedAt: string;
  samples: QuotaCalibrationSample[];
}

interface PendingCleanLaunch {
  startedAt: number;
  sessionKey: string | null;
  accountLabel: string;
  planBucket: PlanBucket;
}

interface CleanConvTracker {
  convKey: string;
  startedAt: number;
  cliInitiated: true;
  sampleRecorded: boolean;
  accountLabel: string;
  planBucket: PlanBucket;
  lastModel: string;
  lastEffort: string;
  peakCumulativeTokens: number;
  peakWeightedTokens: number;
  peakContextTokens: number;
  peakHumanTurns: number;
  peakAssistantTurns: number;
}

export function getUsageCalibrationPath(): string {
  const xdgData =
    process.platform === 'win32'
      ? process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
      : process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share');
  return join(xdgData, 'claudtomachine', 'usage-calibration.json');
}

export function computeModelWeight(rawModel: string): number {
  const modelLower = String(rawModel || '').toLowerCase();
  if (/haiku/.test(modelLower)) return 0.3;
  if (/opus|fable/.test(modelLower)) return 3.0;
  return 1.0;
}

export function computeEffortInfo(
  rawEffort: string,
  rawModel: string,
): { label: string; multiplier: number } {
  const effText = `${rawEffort || ''} ${rawModel || ''}`.toLowerCase();
  if (/\b(m[aá]x|m[aá]ximo)\b/.test(effText)) return { label: 'Máx', multiplier: 4.0 };
  if (/\b(extra|xhigh)\b/.test(effText)) return { label: 'Extra', multiplier: 2.2 };
  if (/\b(alto|high)\b/.test(effText)) return { label: 'Alto', multiplier: 1.5 };
  if (/\b(bajo|low)\b/.test(effText)) return { label: 'Bajo', multiplier: 0.8 };
  if (/\b(medio|medium)\b/.test(effText)) return { label: 'Medio', multiplier: 1.0 };
  return { label: rawEffort || 'Medio', multiplier: 1.0 };
}

export function computeWeightedTokens(
  cumulativeTokens: number,
  rawModel: string,
  rawEffort: string,
): number {
  const safeCum = Math.max(0, Math.round(Number(cumulativeTokens) || 0));
  const weight = computeModelWeight(rawModel);
  const { multiplier } = computeEffortInfo(rawEffort, rawModel);
  return Math.round(safeCum * weight * multiplier);
}

export function inferPlanBucket(planText?: string | null): PlanBucket {
  const txt = String(planText || '').toLowerCase();
  if (/(pro|max|ultra|team|enterprise|equipo)/.test(txt)) return 'pro';
  return 'free';
}

function resolveConvKey(state: RemoteClaudeState | null): string | null {
  if (!state) return null;
  if (state.convId && state.convId.trim()) {
    return `conv:${state.convId.trim()}`;
  }
  const url = String(state.url || '');
  const m = url.match(/\/chat\/([^/?#]+)/i);
  if (m && m[1]) {
    return `conv:${m[1]}`;
  }
  return null;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0]!;
  const idx = Math.max(0, Math.min(sorted.length - 1, p * (sorted.length - 1)));
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  const frac = idx - lo;
  return sorted[lo]! * (1 - frac) + sorted[hi]! * frac;
}

/**
 * Algoritmo adaptativo robusto para estimar el límite real de cuota (en tokens ponderados).
 *
 * Principios:
 * 1. Solo utiliza muestras de sesiones iniciadas vacías (0 mensajes) desde la terminal.
 * 2. Usa Winsorización alrededor de la mediana para evitar que una cuenta ya usada parcialmente
 *    en otra pestaña distorsione el estimado.
 * 3. Combina EWMA (peso a muestras recientes si Anthropic ajusta cuotas) con el percentil 65
 *    (compensa ligeramente ventanas con uso residual previo, que solo pueden tirar hacia abajo).
 */
export function computeAdaptiveQuotaBudget(
  allSamples: QuotaCalibrationSample[],
  planBucket: PlanBucket,
): {
  estimatedWeightedLimit: number;
  priorWeightedLimit: number;
  sampleCount: number;
  calibrated: boolean;
  confidence: number;
  lastSampleWeighted: number | null;
  minSampleWeighted: number | null;
  maxSampleWeighted: number | null;
} {
  const prior = DEFAULT_QUOTA_WEIGHTED_LIMIT[planBucket];
  const samePlan = allSamples.filter(
    (s) => s.planBucket === planBucket && Number.isFinite(s.weightedTokens) && s.weightedTokens > 0,
  );
  const used =
    samePlan.length > 0
      ? samePlan
      : allSamples.filter((s) => Number.isFinite(s.weightedTokens) && s.weightedTokens > 0);

  if (used.length === 0) {
    return {
      estimatedWeightedLimit: prior,
      priorWeightedLimit: prior,
      sampleCount: 0,
      calibrated: false,
      confidence: 0,
      lastSampleWeighted: null,
      minSampleWeighted: null,
      maxSampleWeighted: null,
    };
  }

  const values = used.map((s) => s.weightedTokens);
  const sorted = [...values].sort((a, b) => a - b);
  const lastSampleWeighted = values[values.length - 1] ?? null;
  const minSampleWeighted = sorted[0] ?? null;
  const maxSampleWeighted = sorted[sorted.length - 1] ?? null;

  if (values.length === 1) {
    const s0 = values[0]!;
    const blended = Math.round(0.25 * prior + 0.75 * s0);
    return {
      estimatedWeightedLimit: Math.max(10_000, blended),
      priorWeightedLimit: prior,
      sampleCount: 1,
      calibrated: true,
      confidence: 35,
      lastSampleWeighted,
      minSampleWeighted,
      maxSampleWeighted,
    };
  }

  if (values.length === 2) {
    const blended = Math.round(0.4 * sorted[0]! + 0.6 * sorted[1]!);
    return {
      estimatedWeightedLimit: Math.max(10_000, blended),
      priorWeightedLimit: prior,
      sampleCount: 2,
      calibrated: true,
      confidence: 55,
      lastSampleWeighted,
      minSampleWeighted,
      maxSampleWeighted,
    };
  }

  const med = percentile(sorted, 0.5);
  const lowClamp = med * 0.55;
  const highClamp = med * 1.6;
  const clampedChrono = values.map((v) => Math.max(lowClamp, Math.min(highClamp, v)));
  const clampedSorted = [...clampedChrono].sort((a, b) => a - b);

  // Media móvil exponencial (EWMA) sobre muestras ordenadas cronológicamente
  const alpha = 0.35;
  let ewma = clampedChrono[0]!;
  for (let i = 1; i < clampedChrono.length; i += 1) {
    ewma = alpha * clampedChrono[i]! + (1 - alpha) * ewma;
  }

  const p65 = percentile(clampedSorted, 0.65);
  const estimatedWeightedLimit = Math.max(10_000, Math.round(0.65 * ewma + 0.35 * p65));

  const q25 = percentile(clampedSorted, 0.25);
  const q75 = percentile(clampedSorted, 0.75);
  const relSpread = Math.min(0.6, (q75 - q25) / Math.max(1, med));
  const sampleFactor = Math.min(1, values.length / 8);
  const consistencyFactor = Math.max(0.45, 1 - relSpread);
  const confidence = Math.max(
    45,
    Math.min(96, Math.round((0.35 + 0.6 * sampleFactor * consistencyFactor) * 100)),
  );

  return {
    estimatedWeightedLimit,
    priorWeightedLimit: prior,
    sampleCount: values.length,
    calibrated: true,
    confidence,
    lastSampleWeighted,
    minSampleWeighted,
    maxSampleWeighted,
  };
}

export function estimateRemainingTurns(params: {
  contextTokens: number;
  weightedTokens: number;
  estimatedWeightedLimit: number;
  humanTurns: number;
  assistantTurns: number;
  modelWeight: number;
  effortMultiplier: number;
}): number | null {
  const remainingWeighted = Math.max(0, params.estimatedWeightedLimit - params.weightedTokens);
  if (remainingWeighted <= 0) return 0;

  const mult = Math.max(0.1, params.modelWeight * params.effortMultiplier);
  const remainingRaw = remainingWeighted / mult;
  const completedTurns = Math.max(1, params.assistantTurns);
  const avgTurnGrowth =
    params.contextTokens > 1200
      ? Math.max(600, Math.min(6_000, Math.round((params.contextTokens - 1200) / completedTurns)))
      : 1_500;

  let ctx = Math.max(1_200, params.contextTokens);
  let budgetLeft = remainingRaw;
  let turns = 0;
  while (turns < 99) {
    const nextTurnCost = ctx + avgTurnGrowth;
    if (budgetLeft < nextTurnCost) break;
    budgetLeft -= nextTurnCost;
    ctx += avgTurnGrowth;
    turns += 1;
  }
  return turns;
}

export class UsageCalibrationManager {
  private readonly filePath: string;
  private samples: QuotaCalibrationSample[] = [];
  private pendingCleanLaunch: PendingCleanLaunch | null = null;
  private trackedCleanConvs = new Map<string, CleanConvTracker>();
  private lastActivePlanBucket: PlanBucket = 'free';
  private lastActiveConvKey: string | null = null;

  constructor(filePath = getUsageCalibrationPath()) {
    this.filePath = filePath;
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    try {
      if (!existsSync(this.filePath)) return;
      const raw = readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedCalibrationFile>;
      if (Array.isArray(parsed.samples)) {
        this.samples = parsed.samples
          .filter(
            (s): s is QuotaCalibrationSample =>
              Boolean(s) &&
              typeof s === 'object' &&
              typeof s.weightedTokens === 'number' &&
              Number.isFinite(s.weightedTokens) &&
              s.weightedTokens >= MIN_VALID_WEIGHTED_SAMPLE,
          )
          .slice(-MAX_STORED_SAMPLES);
      }
    } catch {
      this.samples = [];
    }
  }

  private saveToDisk(): void {
    try {
      const dir = dirname(this.filePath);
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true });
      }
      const payload: PersistedCalibrationFile = {
        version: 1,
        updatedAt: new Date().toISOString(),
        samples: this.samples.slice(-MAX_STORED_SAMPLES),
      };
      writeFileSync(this.filePath, JSON.stringify(payload, null, 2), 'utf8');
    } catch {
      // No romper el puente si no se puede escribir en disco
    }
  }

  /**
   * Se llama al enviar un mensaje humano desde la terminal (TUI).
   * Solo marca la sesión como elegible si el chat estaba completamente vacío (0 mensajes).
   */
  markTerminalPromptSent(params: {
    currentState: RemoteClaudeState | null;
    activeAccount: SavedClaudeAccount | null;
    sessionKey: string | null;
  }): boolean {
    const state = params.currentState;
    const msgCount = Math.max(
      state?.messages?.length ?? 0,
      state?.usageStats?.totalMessages ?? 0,
    );
    const planBucket = inferPlanBucket(params.activeAccount?.plan);
    this.lastActivePlanBucket = planBucket;

    if (msgCount > 0) {
      // El chat ya tenía mensajes: no marcar como nueva sesión limpia
      this.pendingCleanLaunch = null;
      return false;
    }

    const existingConvKey = resolveConvKey(state);
    if (existingConvKey) {
      if (!this.trackedCleanConvs.has(existingConvKey)) {
        this.trackedCleanConvs.set(existingConvKey, {
          convKey: existingConvKey,
          startedAt: Date.now(),
          cliInitiated: true,
          sampleRecorded: false,
          accountLabel: params.activeAccount?.label || '',
          planBucket,
          lastModel: state?.currentModel || 'Sonnet',
          lastEffort: state?.currentEffort || 'Medio',
          peakCumulativeTokens: 0,
          peakWeightedTokens: 0,
          peakContextTokens: 0,
          peakHumanTurns: 0,
          peakAssistantTurns: 0,
        });
      }
      this.pendingCleanLaunch = null;
      return true;
    }

    // Estaba en /new sin convId aún: esperar a que Claude asigne el convId
    this.pendingCleanLaunch = {
      startedAt: Date.now(),
      sessionKey: params.sessionKey,
      accountLabel: params.activeAccount?.label || '',
      planBucket,
    };
    return true;
  }

  /**
   * Cancela un lanzamiento pendiente al cambiar de cuenta/sesión manualmente.
   */
  clearPendingCleanLaunch(): void {
    this.pendingCleanLaunch = null;
  }

  /**
   * Observa cada actualización de estado remoto de Claude.
   * Si una conversación iniciada vacía desde la terminal alcanza el límite real,
   * registra la muestra y refina el estimador automáticamente.
   */
  observeRemoteState(params: {
    state: RemoteClaudeState;
    activeAccount: SavedClaudeAccount | null;
    sessionKey: string | null;
  }): { recordedSample: QuotaCalibrationSample | null; eligibilityChanged: boolean } {
    const { state, activeAccount, sessionKey } = params;
    const planBucket = inferPlanBucket(activeAccount?.plan);
    this.lastActivePlanBucket = planBucket;

    const convKey = resolveConvKey(state);
    const prevEligible = this.isCurrentConvEligible();
    this.lastActiveConvKey = convKey;

    const totalMsgs = Math.max(
      state.messages?.length ?? 0,
      state.usageStats?.totalMessages ?? 0,
    );

    // 1) Vincular un pendingCleanLaunch cuando claude.ai/new obtiene su convId real
    if (this.pendingCleanLaunch) {
      const expired = Date.now() - this.pendingCleanLaunch.startedAt > PENDING_CLEAN_TTL_MS;
      const differentSession =
        this.pendingCleanLaunch.sessionKey &&
        sessionKey &&
        this.pendingCleanLaunch.sessionKey !== sessionKey;
      if (expired || differentSession) {
        this.pendingCleanLaunch = null;
      } else if (convKey) {
        // Si saltó de repente a un historial viejo (> 4 mensajes en 1er tick), descartar
        if (totalMsgs <= 4 && !this.trackedCleanConvs.has(convKey)) {
          this.trackedCleanConvs.set(convKey, {
            convKey,
            startedAt: this.pendingCleanLaunch.startedAt,
            cliInitiated: true,
            sampleRecorded: false,
            accountLabel: activeAccount?.label || this.pendingCleanLaunch.accountLabel,
            planBucket: this.pendingCleanLaunch.planBucket,
            lastModel: state.currentModel || 'Sonnet',
            lastEffort: state.currentEffort || 'Medio',
            peakCumulativeTokens: 0,
            peakWeightedTokens: 0,
            peakContextTokens: 0,
            peakHumanTurns: 0,
            peakAssistantTurns: 0,
          });
          // Limitar mapa en memoria a las últimas 25 conversaciones limpias
          if (this.trackedCleanConvs.size > 25) {
            const firstKey = this.trackedCleanConvs.keys().next().value;
            if (firstKey) this.trackedCleanConvs.delete(firstKey);
          }
        }
        this.pendingCleanLaunch = null;
      }
    }

    let recordedSample: QuotaCalibrationSample | null = null;
    const tracker = convKey ? this.trackedCleanConvs.get(convKey) || null : null;

    if (tracker) {
      const stats: ClaudeUsageEstimate | null = state.usageStats ?? null;
      const model = state.currentModel || tracker.lastModel || 'Sonnet';
      const effort = state.currentEffort || tracker.lastEffort || 'Medio';
      tracker.lastModel = model;
      tracker.lastEffort = effort;
      if (activeAccount?.label) tracker.accountLabel = activeAccount.label;
      if (activeAccount?.plan) tracker.planBucket = inferPlanBucket(activeAccount.plan);

      if (stats) {
        const weighted = computeWeightedTokens(stats.cumulativeTokens, model, effort);
        if (stats.cumulativeTokens > tracker.peakCumulativeTokens) {
          tracker.peakCumulativeTokens = stats.cumulativeTokens;
        }
        if (weighted > tracker.peakWeightedTokens) {
          tracker.peakWeightedTokens = weighted;
        }
        if (stats.contextTokens > tracker.peakContextTokens) {
          tracker.peakContextTokens = stats.contextTokens;
        }
        if (stats.humanTurns > tracker.peakHumanTurns) {
          tracker.peakHumanTurns = stats.humanTurns;
        }
        if (stats.assistantTurns > tracker.peakAssistantTurns) {
          tracker.peakAssistantTurns = stats.assistantTurns;
        }
      }

      // 2) Cuando la sesión limpia iniciada desde la terminal alcanza el límite real
      if (
        state.rateLimit?.reached &&
        !tracker.sampleRecorded &&
        tracker.peakAssistantTurns >= 1 &&
        tracker.peakWeightedTokens >= MIN_VALID_WEIGHTED_SAMPLE
      ) {
        tracker.sampleRecorded = true;
        const sample: QuotaCalibrationSample = {
          id: `cal_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
          recordedAt: new Date().toISOString(),
          planBucket: tracker.planBucket,
          convKey: tracker.convKey,
          model: tracker.lastModel,
          effort: tracker.lastEffort,
          cumulativeTokens: tracker.peakCumulativeTokens,
          weightedTokens: tracker.peakWeightedTokens,
          contextTokens: tracker.peakContextTokens,
          humanTurns: tracker.peakHumanTurns,
          assistantTurns: tracker.peakAssistantTurns,
          resetTime: state.rateLimit.resetTime || null,
          accountLabel: tracker.accountLabel,
        };
        this.samples.push(sample);
        if (this.samples.length > MAX_STORED_SAMPLES) {
          this.samples = this.samples.slice(-MAX_STORED_SAMPLES);
        }
        this.saveToDisk();
        recordedSample = sample;
      }
    }

    const nextEligible = this.isCurrentConvEligible();
    return {
      recordedSample,
      eligibilityChanged: prevEligible !== nextEligible,
    };
  }

  isCurrentConvEligible(): boolean {
    if (this.lastActiveConvKey && this.trackedCleanConvs.has(this.lastActiveConvKey)) {
      const tr = this.trackedCleanConvs.get(this.lastActiveConvKey);
      return Boolean(tr && tr.cliInitiated);
    }
    if (
      this.pendingCleanLaunch &&
      Date.now() - this.pendingCleanLaunch.startedAt <= PENDING_CLEAN_TTL_MS
    ) {
      return true;
    }
    return false;
  }

  reset(): void {
    this.samples = [];
    this.trackedCleanConvs.clear();
    this.pendingCleanLaunch = null;
    this.saveToDisk();
  }

  getSnapshot(planOverride?: PlanBucket): UsageCalibrationSnapshot {
    const planBucket = planOverride ?? this.lastActivePlanBucket;
    const stats = computeAdaptiveQuotaBudget(this.samples, planBucket);
    const activeTracker =
      this.lastActiveConvKey ? this.trackedCleanConvs.get(this.lastActiveConvKey) || null : null;
    return {
      planBucket,
      estimatedWeightedLimit: stats.estimatedWeightedLimit,
      priorWeightedLimit: stats.priorWeightedLimit,
      sampleCount: stats.sampleCount,
      totalStoredSamples: this.samples.length,
      calibrated: stats.calibrated,
      confidence: stats.confidence,
      lastSampleWeighted: stats.lastSampleWeighted,
      minSampleWeighted: stats.minSampleWeighted,
      maxSampleWeighted: stats.maxSampleWeighted,
      currentConvCleanEligible: this.isCurrentConvEligible(),
      currentConvSampleRecorded: Boolean(activeTracker?.sampleRecorded),
      recentSamples: this.samples.slice(-5),
    };
  }
}
