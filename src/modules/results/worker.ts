import { and, eq } from 'drizzle-orm';
import { stageResultJobs } from '../../db/schema.ts';
import { isPermanentLlmError } from '../llm/client.ts';
import { isPublicTextError, isTokenBudgetError } from './validation.ts';
import { ReviewRejected } from './pipeline.ts';
import type { ResultPipeline } from './pipeline.ts';
import type { ResultStore } from './store.ts';
import type { LlmSettingsService } from '../llm/settings.ts';

export function createResultWorker(
  store: ResultStore, pipeline: ResultPipeline, settings: LlmSettingsService,
  reportError: (error: unknown) => void = () => {},
  finalResults?: { runNext: (stopped: () => boolean) => Promise<boolean> },
) {
  let stopping = false;
  let started = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | undefined;
  async function execute(stageId: number, owner: string) {
    const row = store.assertLease(stageId, owner);
    let leaseLost = false;
    const heartbeat = setInterval(() => {
      try { store.heartbeat(stageId, owner); }
      catch { leaseLost = true; }
    }, Math.floor(row.work.settings.processing.leaseMs / 3));
    heartbeat.unref();
    try {
      await pipeline.process(stageId, owner, () => stopping || leaseLost);
    } catch (error) {
      if (stopping && !leaseLost) {
        const current = store.job(stageId);
        if (current?.leaseOwner === owner) store.db.update(stageResultJobs).set({
          attempts: Math.max(0, current.attempts - 1), usageComplete: false,
        }).where(and(eq(stageResultJobs.stageId, stageId), eq(stageResultJobs.leaseOwner, owner))).run();
      }
      if (!stopping && !leaseLost) {
        try {
          const current = store.assertLease(stageId, owner);
          const failed = error instanceof ReviewRejected || isPublicTextError(error) || isTokenBudgetError(error) || isPermanentLlmError(error) || !store.current(current.work, stageId) ||
            current.attempts >= current.work.settings.processing.maxAttempts;
          store.db.update(stageResultJobs).set({
            state: failed ? 'failed' : 'pending',
            usageComplete: current.usageComplete && error instanceof ReviewRejected,
            error: error instanceof Error ? error.message : 'Ошибка обработки результата',
            notBefore: store.clock() + current.work.settings.processing.retryDelayMs,
            updatedAt: store.clock(),
          }).where(and(eq(stageResultJobs.stageId, stageId), eq(stageResultJobs.leaseOwner, owner))).run();
        } catch (failure) { reportError(failure); }
      }
    } finally {
      clearInterval(heartbeat);
      store.db.update(stageResultJobs).set({ leaseOwner: null, leaseUntil: null })
        .where(and(eq(stageResultJobs.stageId, stageId), eq(stageResultJobs.leaseOwner, owner))).run();
    }
  }
  async function runNext() {
    if (stopping || running) return false;
    store.discover();
    const claim = store.claim();
    if (!claim) {
      if (!finalResults) return false;
      let processed = false;
      running = finalResults.runNext(() => stopping).then((value) => { processed = value; });
      try { await running; } finally { running = undefined; }
      return processed;
    }
    running = execute(claim.stageId, claim.owner);
    try { await running; } finally { running = undefined; }
    return true;
  }
  async function tick() {
    try { await runNext(); } catch (error) { reportError(error); }
    if (!stopping) {
      timer = setTimeout(() => { void tick(); }, settings.snapshot().processing.pollIntervalMs);
      timer.unref();
    }
  }
  return {
    runNext,
    start() {
      if (started) return;
      started = true;
      void tick();
    },
    async stop() {
      stopping = true;
      clearTimeout(timer);
      await running;
    },
  };
}
export type ResultWorker = ReturnType<typeof createResultWorker>;
