/**
 * Case-repair worker: consumes the repair queue. Each batch gets one purpose='repair' assistant thread,
 * injected with the failing/degraded case list; the AI triages case by case (system defect → evidence only;
 * case/environment issue → stage_case_op minimal fix → real-browser replay to verify → save_repair_result,
 * verified fixes are applied to the real tables server-side). Timeout guard mirrors rcaWorker: overall
 * timeout → steer wrap-up → grace → abort; finally back-marks leftover rows timeout. Crash recovery:
 * sweepStaleRepairRuns back-marks leftover rows (threaded + orphan rows alike) at startup.
 */
import { randomUUID } from 'node:crypto';
import { and, desc, eq, inArray, isNotNull, isNull, lt, sql } from 'drizzle-orm';
import type { Worker } from 'bullmq';
import { logger } from '../logger.js';
import { db } from '../db/client.js';
import { aiThreads, caseRepairs, planRunCases, planRuns, projectVersions, reports, testCases } from '../db/schema.js';
import { cancelThread, ensureSpaceRecord, sendSpaceUserMessage } from '../pi/space/session.js';
import { invalidateCasesCache, invalidateCasesCacheForCase } from '../services/cases.service.js';
import { buildRepairWorker, type RepairJob } from './repairQueue.js';
import { summarizeReportSteps, type StepSummary } from './rcaWorker.js';

interface RepairCaseItem {
  repairId: string;
  caseId: string;
  caseTitle: string;
  reportId: string | null;
  reportStatus: string | null;
  /** Failed + degraded-fallback steps of the case's latest report (degraded ones are the repair's prime targets). */
  steps: StepSummary[];
  /** Latest RCA triage verdict for this case (plan-run analysis), when any — a head start for triage. */
  lastRcaCategory: string | null;
}

/** Task-list prompt: per-case workflow + the triage/verification hard rules. Tool workflow details (browser
 *  driving, stage_case_op usage) live in the tools' own guidelines; here we only pin the batch contract. */
export function buildRepairTaskPrompt(items: RepairCaseItem[]): string {
  const list = items.map((it, i) => {
    const steps = it.steps.length
      ? it.steps.map((s) => `第${s.order}步[${s.degraded ? '降级' : (s.failureReason ?? '失败')}] ${s.humanMessage ?? s.error ?? ''}`).join('；')
      : '（无失败/降级步骤摘要，用 query_stats 的 report_detail 补取）';
    return [
      `${i + 1}. ${it.caseTitle}`,
      `   - repairId: ${it.repairId}`,
      `   - caseId: ${it.caseId}`,
      `   - 最近执行: ${it.reportId ?? '无'}${it.reportStatus ? `（状态: ${it.reportStatus}）` : ''}`,
      `   - 失败与降级步骤摘要: ${steps}`,
      `   - 最近根因归因: ${it.lastRcaCategory ?? '无'}`,
    ].join('\n');
  }).join('\n');
  return [
    `本批用例自愈共 ${items.length} 个用例，请逐个处理：先用 manage_cases get 读原步骤，再到浏览器真实回放确认当前失败模式，按分诊结论修复并验证。`,
    '',
    '## 用例清单',
    list,
    '',
    '## 硬性要求',
    '1. 每个用例的工作流：manage_cases get 读原步骤 → 浏览器真实回放（登录态用 perform_login）→ 按分诊结论修复 → 回放验证；把实测轨迹用 collect_case_steps 编译成 DSL 再落步骤修改；',
    '2. 分诊分支：判定为系统缺陷（被测系统本身的 bug）→ 不修改用例，save_repair_result(status=no_fix) 并附代码仓证据（file:line）；判定为用例问题或环境问题 → 用 stage_case_op 做最小修复（优先 update_step 修正定位/步骤；update_case 只允许改 url/expectedOutcome），回放验证通过后 save_repair_result(status=fixed, replayVerified=true, appliedOpLocalIds=[改动项 localId]);',
    '3. 禁止动作：delete_case / move_case / delete_step 任何时候都不允许；',
    '4. 每个用例真实回放不超过 3 次；修复两轮后仍失败的用例 save_repair_result(status=failed) 并注明原因；',
    '5. 被测对象是 mobile/app 或非浏览器形态的用例，直接 save_repair_result(status=no_fix, category=other) 并注明暂不支持；',
    '6. 每个用例恰好调用一次 save_repair_result（repairId 用清单里的原值）；全部处理完后发一条结案总结：各类数量 + 关键修复，不超过 10 行。',
  ].join('\n');
}

/** Collects the batch's repair rows joined with each case's latest report (DISTINCT ON via idx_reports_case_created,
 *  same query as the case-list backfill) and its latest RCA category. Step summaries are truncated to 500 chars. */
async function collectRepairItems(batchId: string): Promise<RepairCaseItem[]> {
  const rows = await db.select({
    id: caseRepairs.id,
    caseId: caseRepairs.caseId,
    title: testCases.title,
  }).from(caseRepairs)
    .innerJoin(testCases, eq(testCases.id, caseRepairs.caseId))
    .where(eq(caseRepairs.batchId, batchId));
  if (rows.length === 0) return [];
  const caseIds = rows.map((r) => r.caseId);
  const lastRunByCase = new Map<string, { reportId: string; status: string; stepResults: unknown }>();
  const lastRuns = await db.selectDistinctOn([reports.caseId], {
    caseId: reports.caseId, reportId: reports.id, status: reports.status, stepResults: reports.stepResults,
  }).from(reports).where(inArray(reports.caseId, caseIds)).orderBy(reports.caseId, desc(reports.createdAt));
  for (const r of lastRuns) lastRunByCase.set(r.caseId, r);
  const lastRcaByCase = new Map<string, string>();
  const rcaRows = await db.selectDistinctOn([planRunCases.caseId], {
    caseId: planRunCases.caseId,
    category: sql<string | null>`${planRunCases.rca}->>'category'`,
  }).from(planRunCases)
    .innerJoin(planRuns, eq(planRuns.id, planRunCases.planRunId))
    .where(and(inArray(planRunCases.caseId, caseIds), isNotNull(planRunCases.rca)))
    .orderBy(planRunCases.caseId, desc(planRuns.startedAt));
  for (const r of rcaRows) if (r.category) lastRcaByCase.set(r.caseId, r.category);
  return rows.map((r) => {
    const lr = lastRunByCase.get(r.caseId);
    const steps = Array.isArray(lr?.stepResults)
      ? summarizeReportSteps(lr!.stepResults as Array<Record<string, unknown>>, true)
      : [];
    return {
      repairId: r.id,
      caseId: r.caseId,
      caseTitle: r.title ?? '未知用例',
      reportId: lr?.reportId ?? null,
      reportStatus: lr?.status ?? null,
      steps,
      lastRcaCategory: lastRcaByCase.get(r.caseId) ?? null,
    };
  });
}

/** Guard order: batch rows exist → terminal-completion idempotency (crash retry on a fully-terminal batch is a no-op).
 *  The thread row is inserted first; session creation / first-message failure only logs without deleting the row;
 *  leftovers get back-marked timeout via fillTimeoutRepairRows. Crash retry reuses rows' existing threadId. */
export async function processRepairJob(data: RepairJob): Promise<void> {
  const rows = await db.select().from(caseRepairs).where(eq(caseRepairs.batchId, data.batchId));
  if (rows.length === 0) return;
  const existingThreadId = rows.find((r) => r.threadId)?.threadId ?? null;
  const pending = rows.filter((r) => r.status === 'queued' || r.status === 'running');
  if (existingThreadId && pending.length === 0) return; // batch already fully terminal
  const first = rows[0];
  if (!first) return;
  const versionId = first.versionId;

  const threadId = existingThreadId ?? randomUUID();
  let outcome: 'done' | 'timeout' | 'error' = 'done';
  if (!existingThreadId) {
    await db.insert(aiThreads).values({
      id: threadId,
      kind: 'version',
      versionId,
      purpose: 'repair',
      title: `用例自愈 · ${rows.length} 条用例`,
      piThreadId: '', // createSpaceSessionFactory backfills sessionFile once the session is up
      createdByUserId: first.createdByUserId,
    });
  }
  try {
    // Rows go running first (the case list's "repairing" badge reads this state); invalidate the list cache so the badge shows immediately
    await db.update(caseRepairs).set({ status: 'running', threadId, startedAt: new Date() })
      .where(and(eq(caseRepairs.batchId, data.batchId), eq(caseRepairs.status, 'queued')));
    const ver = (await db.select({ projectId: projectVersions.projectId }).from(projectVersions).where(eq(projectVersions.id, versionId)).limit(1))[0];
    if (ver) await invalidateCasesCache(ver.projectId);
    await ensureSpaceRecord(threadId);
    const items = await collectRepairItems(data.batchId);
    await runWithTimeout(threadId, () => sendSpaceUserMessage(threadId, buildRepairTaskPrompt(items)));
  } catch (e) {
    outcome = 'error';
    logger.error({ err: e, batchId: data.batchId, threadId }, 'repair session failed');
  } finally {
    await fillTimeoutRepairRows(data.batchId, threadId, outcome);
  }
}

/** Fallback marking: batch-writes timeout on this batch's rows that never reached a terminal status
 *  (the inArray filter guarantees never overwriting conclusions the AI already persisted via save_repair_result). */
async function fillTimeoutRepairRows(
  batchId: string,
  threadId: string | null,
  outcome: 'done' | 'timeout' | 'error' = 'timeout',
): Promise<number> {
  const summary = outcome === 'done' ? '自愈会话结束仍未落库结论'
    : outcome === 'error' ? '自愈会话异常中断' : '自愈超时未完成';
  const rows = await db.update(caseRepairs).set({
    status: 'timeout',
    error: summary,
    finishedAt: new Date(),
  }).where(and(
    eq(caseRepairs.batchId, batchId),
    inArray(caseRepairs.status, ['queued', 'running']),
  )).returning({ id: caseRepairs.id, caseId: caseRepairs.caseId });
  for (const r of rows) await invalidateCasesCacheForCase(r.caseId);
  return rows.length;
}

// Timeout constants mirror rcaWorker: overall timeout defaults to 45min (real-browser replays are slower than
// RCA evidence-gathering); on expiry steer wrap-up first, grace defaults to 5min then abort. Tunable via env
// (REPAIR_TIMEOUT_MS / REPAIR_GRACE_MS); the timeout test sets them to 200ms to drive it.
const REPAIR_TIMEOUT_MS = Number(process.env.REPAIR_TIMEOUT_MS) || 45 * 60_000;
const REPAIR_GRACE_MS = Number(process.env.REPAIR_GRACE_MS) || 5 * 60_000;

async function runWithTimeout(threadId: string, fn: () => Promise<void>): Promise<'done' | 'timeout'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeoutP = new Promise<'timeout'>((resolve) => { timer = setTimeout(() => resolve('timeout'), REPAIR_TIMEOUT_MS); });
    const r = await Promise.race([fn().then(() => 'done' as const), timeoutP]);
    if (r === 'done') return 'done';
    logger.warn({ threadId }, 'repair timeout; steering wrap-up');
    try {
      await Promise.race([
        sendSpaceUserMessage(threadId, '整体修复已超时：立即停止新的修复，把已完成结论逐个用 save_repair_result 落库（未修好的标 failed）并发一句结案总结；未处理的用例不用补。', 'steer'),
        new Promise((resolve) => { timer = setTimeout(resolve, REPAIR_GRACE_MS); }),
      ]);
    } catch { /* steer failure is treated as timeout */ }
    cancelThread(threadId);
    return 'timeout';
  } finally {
    // Covers the fn-throws/early-return paths, leaving no 45min dangling timer
    if (timer) clearTimeout(timer);
  }
}

/**
 * Crash-recovery sweep: on process death finally never runs, so pre-crash rows hang at queued/running forever.
 * Two classes: ① rows of dead repair threads (purpose='repair', older than timeout+grace+5min margin); ② orphan rows
 * that went running but never got a thread (crash in the narrow window between the two writes). Younger threads may
 * be another replica's live repair (multi-replica prod), never touched.
 */
export async function sweepStaleRepairRuns(): Promise<number> {
  const cutoff = new Date(Date.now() - (REPAIR_TIMEOUT_MS + REPAIR_GRACE_MS + 5 * 60_000));
  let filled = 0;
  const deadThreads = await db.select({ id: aiThreads.id }).from(aiThreads)
    .where(and(eq(aiThreads.purpose, 'repair'), lt(aiThreads.createdAt, cutoff)));
  for (const t of deadThreads) {
    const rows = await db.select({ batchId: caseRepairs.batchId }).from(caseRepairs)
      .where(and(eq(caseRepairs.threadId, t.id), inArray(caseRepairs.status, ['queued', 'running'])));
    for (const b of [...new Set(rows.map((r) => r.batchId))]) {
      filled += await fillTimeoutRepairRows(b, t.id, 'timeout');
    }
  }
  const orphans = await db.select({ batchId: caseRepairs.batchId }).from(caseRepairs)
    .where(and(
      isNull(caseRepairs.threadId),
      inArray(caseRepairs.status, ['queued', 'running']),
      lt(caseRepairs.createdAt, cutoff),
    ));
  for (const b of [...new Set(orphans.map((r) => r.batchId))]) {
    filled += await fillTimeoutRepairRows(b, null, 'timeout');
  }
  if (filled > 0) logger.warn({ filled, cutoff: cutoff.toISOString() }, 'repair crash-recovery sweep filled stale rows');
  return filled;
}

let _worker: Worker<RepairJob> | null = null;

/** Called at API process startup. Runs the crash-recovery sweep first (including inline mode without redis), then decides whether to build a worker based on REDIS_URL. */
export async function startRepairWorker(): Promise<void> {
  try {
    await sweepStaleRepairRuns();
  } catch (e) {
    logger.warn({ err: (e as Error).message }, 'repair crash-recovery sweep failed');
  }
  if (!process.env.REDIS_URL) {
    logger.warn('REDIS_URL not set; repair queue disabled (inline repair)');
    return;
  }
  try {
    _worker = buildRepairWorker(processRepairJob);
    _worker.on('ready', () => logger.info('repair worker ready'));
    _worker.on('error', (err) => logger.warn({ err: err.message }, 'repair worker error'));
    _worker.on('failed', (job, err) => logger.warn({ jobId: job?.id, err: err.message }, 'repair job failed'));
    logger.info('repair worker started');
  } catch (e) {
    logger.warn({ err: (e as Error).message }, 'repair worker init failed; continuing inline');
    _worker = null;
    return;
  }
  registerShutdown();
}

let _shutdownRegistered = false;
function registerShutdown(): void {
  if (_shutdownRegistered) return;
  _shutdownRegistered = true;
  const stop = async (sig: string) => {
    if (!_worker) return;
    logger.info({ sig }, 'shutting down repair worker');
    try { await _worker.close(); } catch (e) { logger.warn({ err: (e as Error).message }, 'repair worker close failed'); }
  };
  process.on('SIGTERM', () => void stop('SIGTERM'));
  process.on('SIGINT', () => void stop('SIGINT'));
}
