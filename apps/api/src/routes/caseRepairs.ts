/**
 * Case-repair API (/api/case-repairs). Mounted on its own path (a GET /cases/repairs would be shadowed by
 * GET /cases/:id). Three responsibilities:
 *  - POST /            create a batch (one queued row per case) and enqueue the repair worker
 *  - GET  / and /:id   list/read rows (snapshot never leaves the server; exposed as a hasSnapshot boolean)
 *  - POST /:id/rollback restore the pre-repair state from the raw-row snapshot (single transaction)
 */
import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { and, desc, eq, gt, inArray, ne } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db/client.js';
import { caseRepairs, projectVersions, testCases, testSteps } from '../db/schema.js';
import { HttpError } from '../middleware/errorHandler.js';
import { assertCaseVisible } from '../services/projectAccess.js';
import { invalidateCasesCache, invalidateCasesCacheForCase } from '../services/cases.service.js';

export const caseRepairsRoute = Router();

const CreateBody = z.object({
  caseIds: z.array(z.string().uuid()).min(1).max(50),
  versionId: z.string().uuid(),
});

/** Wire shape returned to the frontend: snapshot redacted to a boolean (it contains raw rows incl. secret placeholders). */
function publicRow(r: typeof caseRepairs.$inferSelect & { caseTitle?: string | null }) {
  const { beforeSnapshot, ...rest } = r;
  void beforeSnapshot;
  return { ...rest, hasSnapshot: !!beforeSnapshot };
}

async function assertRowVisible(rowId: string, user: NonNullable<Express.Request['user']>) {
  const row = (await db.select().from(caseRepairs).where(eq(caseRepairs.id, rowId)).limit(1))[0];
  if (!row) throw new HttpError(404, 'not_found', 'repair not found');
  await assertCaseVisible(row.caseId, user);
  return row;
}

caseRepairsRoute.post('/', async (req, res) => {
  const body = CreateBody.parse(req.body);
  const { caseIds, versionId } = body;
  // Per-case visibility: same authorization bar as PATCH /cases/:id (projectAccess)
  for (const id of caseIds) await assertCaseVisible(id, req.user!);
  const caseRows = await db.select({ id: testCases.id, versionId: testCases.versionId }).from(testCases).where(inArray(testCases.id, caseIds));
  if (caseRows.length !== caseIds.length) throw new HttpError(404, 'not_found', 'case not found');
  const wrongVersion = caseRows.filter((c) => c.versionId !== versionId);
  if (wrongVersion.length > 0) throw new HttpError(400, 'version_mismatch', '所选用例与版本不一致');

  // One in-flight batch per case: a queued/running row means a repair thread is (or may soon be) driving this case
  const inflight = await db.select({ caseId: caseRepairs.caseId }).from(caseRepairs)
    .where(and(inArray(caseRepairs.caseId, caseIds), inArray(caseRepairs.status, ['queued', 'running'])));
  if (inflight.length > 0) {
    const conflict = [...new Set(inflight.map((r) => r.caseId))];
    throw new HttpError(409, 'repair_in_progress', `以下用例已有进行中的自愈，请等其结束再试: ${conflict.join(', ')}`);
  }

  const batchId = randomUUID();
  const rows = await db.insert(caseRepairs).values(
    caseIds.map((caseId) => ({
      caseId,
      versionId,
      batchId,
      trigger: 'manual' as const,
      createdByUserId: (req.user as { userId?: string } | undefined)?.userId ?? null,
    })),
  ).returning();

  // The case list reads repairing badges through the 30s project cache — invalidate so the badge shows immediately
  const ver = (await db.select({ projectId: projectVersions.projectId }).from(projectVersions).where(eq(projectVersions.id, versionId)).limit(1))[0];
  if (ver) await invalidateCasesCache(ver.projectId);

  // Dynamic import avoids the route→queue→worker→session static cycle (runPlan.ts enqueue pattern)
  const { enqueueRepairBatch } = await import('../scheduler/repairQueue.js');
  await enqueueRepairBatch(batchId);

  res.status(201).json({ batchId, repairs: rows.map((r) => publicRow(r)) });
});

caseRepairsRoute.get('/', async (req, res) => {
  const { batchId, caseIds } = req.query as { batchId?: string; caseIds?: string };
  if (!batchId && !caseIds) throw new HttpError(400, 'bad_request', 'batchId or caseIds is required');
  const ids = caseIds ? caseIds.split(',').map((s) => s.trim()).filter(Boolean) : [];
  const rows = await db.select({
    row: caseRepairs,
    caseTitle: testCases.title,
  }).from(caseRepairs)
    .innerJoin(testCases, eq(testCases.id, caseRepairs.caseId))
    .where(batchId ? eq(caseRepairs.batchId, batchId) : inArray(caseRepairs.caseId, ids))
    .orderBy(desc(caseRepairs.createdAt))
    .limit(200);
  for (const r of rows) await assertCaseVisible(r.row.caseId, req.user!);
  res.json(rows.map((r) => publicRow({ ...r.row, caseTitle: r.caseTitle })));
});

caseRepairsRoute.get('/:id', async (req, res) => {
  const row = await assertRowVisible(req.params.id!, req.user!);
  const c = (await db.select({ title: testCases.title }).from(testCases).where(eq(testCases.id, row.caseId)).limit(1))[0];
  res.json(publicRow({ ...row, caseTitle: c?.title ?? null }));
});

caseRepairsRoute.post('/:id/rollback', async (req, res) => {
  const row = await assertRowVisible(req.params.id!, req.user!);
  if (row.status !== 'fixed') throw new HttpError(409, 'not_rolled_backable', '只有修复成功的自愈才能回滚');
  if (!row.beforeSnapshot) throw new HttpError(409, 'no_snapshot', '该修复没有快照，无法回滚');
  if (row.rolledBackAt) throw new HttpError(409, 'already_rolled_back', '该修复已回滚过');
  // A later repair already applied on top → rolling this one back would stomp the newer state; refuse.
  // ne(id): exclude self — applied_at carries sub-second precision and a JS Date round-trip can
  // mis-order identical timestamps (only hit with raw-SQL seeded rows, but the guard should not
  // rely on that being unreachable).
  if (row.appliedAt) {
    const newer = await db.select({ id: caseRepairs.id }).from(caseRepairs)
      .where(and(eq(caseRepairs.caseId, row.caseId), gt(caseRepairs.appliedAt, row.appliedAt), ne(caseRepairs.id, row.id)))
      .limit(1);
    if (newer.length > 0) throw new HttpError(409, 'superseded', '该用例之后已有更新的修复落库，不能再回滚这次');
  }

  const snap = row.beforeSnapshot as {
    case: { url?: string | null; expectedOutcome?: string | null };
    steps: Array<Record<string, unknown>>;
  };
  await db.transaction(async (tx) => {
    // Mutable subset only: the repair gate confines case-level changes to url/expectedOutcome, so the restore is exact
    await tx.update(testCases).set({
      url: snap.case?.url ?? null,
      expectedOutcome: snap.case?.expectedOutcome ?? null,
    }).where(eq(testCases.id, row.caseId));
    await tx.delete(testSteps).where(eq(testSteps.caseId, row.caseId));
    if (snap.steps.length > 0) {
      await tx.insert(testSteps).values(snap.steps.map((s) => ({
        caseId: row.caseId,
        order: Number(s.order ?? 0),
        delayMs: (s.delayMs as number | null) ?? null,
        source: String(s.source ?? 'agent'),
        tabRef: (s.tabRef as string | null) ?? null,
        sensitive: s.sensitive === true,
        componentKind: (s.componentKind as string | null) ?? null,
        secretCiphertext: (s.secretCiphertext as string | null) ?? null,
        secretIv: (s.secretIv as string | null) ?? null,
        secretTag: (s.secretTag as string | null) ?? null,
        instruction: (s.instruction as string | null) ?? null,
        compiled: (s.compiled as unknown[] | null) ?? null,
        assertion: (s.assertion as unknown) ?? null,
        mobileOs: (s.mobileOs as string | null) ?? null,
      })));
    }
  });
  await db.update(caseRepairs).set({ rolledBackAt: new Date() }).where(eq(caseRepairs.id, row.id));
  await invalidateCasesCacheForCase(row.caseId);
  res.json({ ok: true });
});
