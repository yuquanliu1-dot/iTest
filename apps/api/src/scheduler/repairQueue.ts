/**
 * Case-repair queue: one batch = one job, driven by a repair thread that replays failing cases in a
 * real browser and writes back verified fixes. Global concurrency 1 — never contends with the
 * execution engine (or the RCA worker) for chromium beyond one browser at a time. REDIS_URL missing →
 * inline fire-and-forget (dev/single container), same degraded mode as the exec/RCA queues.
 */
import { Queue, Worker } from 'bullmq';
import { getRedis } from './queue.js';
import { logger } from '../logger.js';

export const REPAIR_QUEUE_NAME = 'case-repair';

export type RepairJob = { kind: 'repair'; batchId: string };

let _queue: Queue<RepairJob> | null = null;

export function isRepairQueueReady(): boolean {
  return !!process.env.REDIS_URL;
}

export function getRepairQueue(): Queue<RepairJob> {
  if (!_queue) {
    _queue = new Queue<RepairJob>(REPAIR_QUEUE_NAME, { connection: getRedis() });
  }
  return _queue;
}

/** Build the repair worker (called at scheduler startup). concurrency=1: globally serial repairs. */
export function buildRepairWorker(processor: (job: RepairJob) => Promise<void>): Worker<RepairJob> {
  return new Worker<RepairJob>(REPAIR_QUEUE_NAME, async (job) => processor(job.data), {
    connection: getRedis(),
    concurrency: 1,
  });
}

/** Enqueue a repair batch. Dynamic import of repairWorker avoids the static cycle (route→queue→worker→session→…). */
export async function enqueueRepairBatch(batchId: string): Promise<void> {
  const job: RepairJob = { kind: 'repair', batchId };
  if (isRepairQueueReady()) {
    try {
      await getRepairQueue().add(REPAIR_QUEUE_NAME, job);
      return;
    } catch (e) {
      logger.warn({ err: e, batchId }, 'repair queue add failed; running inline');
    }
  }
  const { processRepairJob } = await import('./repairWorker.js');
  void processRepairJob(job).catch((err) => logger.error({ err, batchId }, 'inline repair job crashed'));
}

/** For tests/teardown only. */
export async function __closeRepairQueue(): Promise<void> {
  if (_queue) await _queue.close();
  _queue = null;
}
