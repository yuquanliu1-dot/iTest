import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/client.js';
import { caseRepairs, environmentObjects, testCases, groups, scenarios, projectVersions, projects, testSteps, reports, planRunCases, planRuns } from '../db/schema.js';
import { and, desc, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import { HttpError } from '../middleware/errorHandler.js';
import { assertCaseVisible, assertProductLineVisible, assertProjectVisible, assertVersionVisible, visibleProjectIds } from '../services/projectAccess.js';
import { copyCaseCore, createCase, deleteCase, getCaseDetail, groupProjectId, invalidateCasesCache, tagsForCases, updateCase } from '../services/cases.service.js';
import { attachCreators } from '../lib/creator.js';
import { cache } from '../lib/cache.js';
import { casesForProjectKey } from '../lib/cache-keys.js';

export const casesRoute = Router();

const CaseBodyBase = z.object({
  title: z.string().min(1).max(200),
  description: z.string().optional(),
  priority: z.enum(['P0', 'P1', 'P2', 'P3']).default('P1'),
  requirementId: z.string().uuid().optional(),
  groupId: z.string().uuid(),
  versionId: z.string().uuid().optional(),
  url: z.string().optional(),
  webServiceRef: z.string().max(64).nullable().optional(),
  windowStrategy: z.enum(['maximize', 'current', 'custom']).default('maximize'),
  windowWidth: z.number().int().min(200).max(10000).optional(),
  windowHeight: z.number().int().min(200).max(10000).optional(),
  incognito: z.boolean().default(false),
  tagIds: z.array(z.string().uuid()).optional(),
  /** Requirement number (free-text external number, not a requirements FK). */
  requirementNo: z.string().max(64).nullable().optional(),
  /** Track 1: case-level expected outcome description (natural language). After replay, the vision LLM judges it using the final screenshot. */
  expectedOutcome: z.string().max(4000).nullable().optional(),
});

const CaseStatusEnum = z.enum(['draft', 'review', 'ready', 'deprecated']);

function checkWindowStrategy(
  val: { windowStrategy?: string; windowWidth?: number; windowHeight?: number },
  ctx: z.RefinementCtx,
): void {
  if (val.windowStrategy === 'custom' && (!val.windowWidth || !val.windowHeight)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['windowWidth'],
      message: 'windowWidth and windowHeight are required when windowStrategy is custom',
    });
  }
}

const CreateBody = CaseBodyBase.superRefine(checkWindowStrategy);
const PatchBody = CaseBodyBase.partial()
  .extend({
    scenarioId: z.string().uuid().nullable().optional(),
    status: CaseStatusEnum.optional(),
    // Case description may be empty; cap aligned with expectedOutcome
    description: z.string().max(4000).nullable().optional(),
    // Case-level init URL may be empty (clears the override, falls back to the group/project inheritance chain).
    // Relative paths are accepted: same policy as the create endpoint (CaseBodyBase) — the execution layer joins a
    // relative url with the environment web service origin (spec 2026-10-16); the .url() "protocol required" check would otherwise make the UI unable to edit saved relative-path cases.
    url: z.string().nullable().optional(),
    webServiceRef: z.string().max(64).nullable().optional(),
    // Case default environment id; null = clear, undefined = leave unchanged
    defaultEnvId: z.string().uuid().nullable().optional(),
    // Bound dataset id; null = unbind, undefined = leave unchanged
    datasetId: z.string().uuid().nullable().optional(),
    // Dataset row selection: array of enabled row indexes. [] = all enabled rows; null = clear the selection.
    // Cross-field validation (dataset must be bound first / indexes within range) is done in the service layer (superRefine at the end of PatchBody).
    datasetRowIndexes: z.array(z.number().int().min(0)).max(500).nullable().optional(),
    // 2026-10-07: mobile support; 2026-11-16: desktop (Electron) support
    // 2026-11-17: the mobile / desktop device now lives inside the environment — the case binds it by object label.
    platform: z.enum(['web', 'mobile', 'desktop']).optional(),
    /** Mobile device object bound to the case (an environment_objects label of type 'mobile' in the bound environment). */
    mobileServiceRef: z.string().max(120).nullable().optional(),
    /** Desktop device object bound to the case (an environment_objects label of type 'desktop' in the bound environment). */
    desktopServiceRef: z.string().max(120).nullable().optional(),
    appRef: z.object({
      bundleId: z.string().min(1).max(256),
      appPath: z.string().optional(),
      launchArgs: z.array(z.string()).max(50).optional(),
    }).nullable().optional(),
  })
  .superRefine(checkWindowStrategy);

/** Case list cache TTL: explicit invalidation on write paths + 30s fallback (minor drift sources like titles/version names/group names stay stale until expiry). */
const CASES_LIST_TTL_MS = 30_000;

type RawCaseRow = typeof testCases.$inferSelect;

export type CaseLastRun = {
  reportId: string;
  status: string;
  healed: boolean;
  degraded: boolean;
  at: Date;
};

/** Execution-result bucket for the list "最近执行" column and the ?lastRun= filter.
 *  Precedence: repairing (active AI repair masks everything) > failed > degraded > healed > passed
 *  (degraded wins when co-present with healed on a passed row). */
export function lastRunBucket(r: { lastRun: CaseLastRun | null }): 'repairing' | 'failed' | 'degraded' | 'healed' | 'passed' | null {
  const lr = r.lastRun;
  if (!lr) return null;
  // 'repairing' is the synthesized mask status for actively-repairing cases; a real in-flight report
  // (status 'running') carries no result yet, so it matches no bucket.
  if (lr.status === 'repairing') return 'repairing';
  if (lr.status === 'failed') return 'failed';
  if (lr.status === 'passed') {
    if (lr.degraded) return 'degraded';
    if (lr.healed) return 'healed';
    return 'passed';
  }
  return null;
}

/** Enrichment + mapping: scenarioTitle/versionName/tags/step solidification progress/project ownership/createdBy.
 *  The project branch's output goes into the cache as a whole (priority/scenarioId/versionIds/solidified filters are
 *  applied after the cache; the fields all four need are kept on the mapped rows). */
async function mapCaseRows(rows: RawCaseRow[]) {
  // Bring scenario titles back along so the frontend does not issue a detail request per case
  const sids = [...new Set(rows.map((r) => r.scenarioId).filter((v): v is string => !!v))];
  const sById = new Map<string, { id: string; title: string }>();
  if (sids.length > 0) {
    const scRows = await db
      .select({ id: scenarios.id, title: scenarios.title })
      .from(scenarios)
      .where(inArray(scenarios.id, sids));
    for (const s of scRows) sById.set(s.id, s);
  }
  // Same technique: batch-backfill tags (avoids N+1)
  const caseIds = rows.map((r) => r.id);
  const tagsByCase = await tagsForCases(caseIds);
  // Batch-backfill step solidification progress (total / non-null compiled count): shared by the list "solidified" column and the ?solidified=none filter
  const stepsByCase = new Map<string, { total: number; compiled: number }>();
  if (caseIds.length > 0) {
    const agg = await db
      .select({
        caseId: testSteps.caseId,
        total: sql<number>`count(*)::int`,
        compiled: sql<number>`count(${testSteps.compiled})::int`,
      })
      .from(testSteps)
      .where(inArray(testSteps.caseId, caseIds))
      .groupBy(testSteps.caseId);
    for (const a of agg) stepsByCase.set(a.caseId, { total: a.total, compiled: a.compiled });
  }
  // Batch-resolve version names: project-scoped fetches interleave versions, and the frontend needs names
  const vids = [...new Set(rows.map((r) => r.versionId).filter((v): v is string => !!v))];
  const vById = new Map<string, string>();
  if (vids.length > 0) {
    const vRows = await db
      .select({ id: projectVersions.id, name: projectVersions.name })
      .from(projectVersions)
      .where(inArray(projectVersions.id, vids));
    for (const v of vRows) vById.set(v.id, v.name);
  }
  // Batch-backfill owning project (under the product-line dimension the list interleaves projects; the frontend uses it to flag "cross-project" and filter by project)
  const gidsAll = [...new Set(rows.map((r) => r.groupId).filter((v): v is string => !!v))];
  const projectByGroup = new Map<string, { id: string; name: string }>();
  if (gidsAll.length > 0) {
    const gs = await db
      .select({ id: groups.id, projectId: groups.projectId, projectName: projects.name })
      .from(groups)
      .innerJoin(projects, eq(projects.id, groups.projectId))
      .where(inArray(groups.id, gidsAll));
    for (const g of gs) projectByGroup.set(g.id, { id: g.projectId, name: g.projectName });
  }
  // Batch-backfill the latest execution per case (DISTINCT ON + idx_reports_case_created): drives the "最近执行" column and the ?lastRun= filter
  const lastRunByCase = new Map<string, CaseLastRun>();
  if (caseIds.length > 0) {
    const lastRuns = await db
      .selectDistinctOn([reports.caseId], {
        caseId: reports.caseId,
        reportId: reports.id,
        status: reports.status,
        healed: reports.healed,
        degraded: reports.degraded,
        at: reports.createdAt,
      })
      .from(reports)
      .where(inArray(reports.caseId, caseIds))
      .orderBy(reports.caseId, desc(reports.createdAt));
    for (const r of lastRuns) lastRunByCase.set(r.caseId, r);
  }
  // Latest RCA attribution per case (same DISTINCT ON pattern as overview.ts): drives the failure-attribution chip on failed rows
  const lastRcaByCase = new Map<string, string>();
  if (caseIds.length > 0) {
    const rcaRows = await db
      .selectDistinctOn([planRunCases.caseId], {
        caseId: planRunCases.caseId,
        category: sql<string | null>`${planRunCases.rca}->>'category'`,
      })
      .from(planRunCases)
      .innerJoin(planRuns, eq(planRuns.id, planRunCases.planRunId))
      .where(and(inArray(planRunCases.caseId, caseIds), isNotNull(planRunCases.rca)))
      .orderBy(planRunCases.caseId, desc(planRuns.startedAt));
    for (const r of rcaRows) if (r.category) lastRcaByCase.set(r.caseId, r.category);
  }
  // Active AI repairs (queued/running) mask the bucket with "repairing" (distinct from a real in-flight
  // report's 'running' so the UI can render 修复中 instead of 执行中): the list shows the badge and the
  // ?lastRun=repairing filter matches — even for cases that never ran (synthesized lastRun).
  const repairingCaseIds = new Set<string>();
  if (caseIds.length > 0) {
    const activeRepairs = await db.select({ caseId: caseRepairs.caseId }).from(caseRepairs)
      .where(and(inArray(caseRepairs.caseId, caseIds), inArray(caseRepairs.status, ['queued', 'running'])));
    for (const r of activeRepairs) repairingCaseIds.add(r.caseId);
  }
  return attachCreators(
    rows.map((r) => {
      const p = projectByGroup.get(r.groupId);
      const baseLastRun = lastRunByCase.get(r.id) ?? null;
      const lastRun = repairingCaseIds.has(r.id)
        ? {
          reportId: baseLastRun?.reportId ?? '',
          status: 'repairing',
          healed: false,
          degraded: false,
          at: baseLastRun?.at ?? new Date(),
        }
        : baseLastRun;
      return {
        ...r,
        scenarioTitle: r.scenarioId ? (sById.get(r.scenarioId)?.title ?? null) : null,
        versionName: vById.get(r.versionId) ?? null,
        tags: tagsByCase.get(r.id) ?? [],
        stepsTotal: stepsByCase.get(r.id)?.total ?? 0,
        stepsCompiled: stepsByCase.get(r.id)?.compiled ?? 0,
        projectId: p?.id ?? null,
        projectName: p?.name ?? null,
        lastRun,
        lastRcaCategory: lastRcaByCase.get(r.id) ?? null,
      };
    }),
  );
}

/** All raw case rows within a project (two-stage groups → cases query). */
async function loadProjectCaseRows(projectId: string): Promise<RawCaseRow[]> {
  const gs = await db.select().from(groups).where(eq(groups.projectId, projectId));
  const gids = gs.map((g) => g.id);
  return gids.length ? await db.select().from(testCases).where(inArray(testCases.groupId, gids)) : [];
}

casesRoute.get('/', async (req, res) => {
  const { priority, groupId, projectId, scenarioId, productLineId, solidified } = req.query as Record<string, string | undefined>;
  // versionIds filter: comma-separated or repeated params both work; narrowed only within visible projects, no extra visibility assertion needed
  const rawVersionIds = (req.query as Record<string, string | string[] | undefined>).versionIds;
  const versionIds = (Array.isArray(rawVersionIds) ? rawVersionIds : rawVersionIds != null ? [rawVersionIds] : [])
    .flatMap((v) => v.split(','))
    .filter((v) => v.length > 0);
  // lastRun filter: comma-separated buckets (failed/degraded/healed/passed; repairing added by the repair routes)
  const rawLastRun = (req.query as Record<string, string | string[] | undefined>).lastRun;
  const lastRunValues = (Array.isArray(rawLastRun) ? rawLastRun : rawLastRun != null ? [rawLastRun] : [])
    .flatMap((v) => v.split(','))
    .filter((v) => v.length > 0);
  let rows;
  if (productLineId) {
    // Product-line dimension: pull cases of all projects in the line at once, feeding the plan "add case" pool
    // (the read entry for cross-project shared cases. Visibility inherits product line → org → visibleOrgIdsFor, see assertProductLineVisible).
    await assertProductLineVisible(productLineId, req.user!);
    const pids = (await db
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.productLineId, productLineId))).map((p) => p.id);
    const gs = pids.length
      ? await db.select().from(groups).where(inArray(groups.projectId, pids))
      : [];
    const gids = gs.map((g) => g.id);
    rows = await mapCaseRows(gids.length
      ? (await db.select().from(testCases).where(inArray(testCases.groupId, gids)))
      : []);
  } else if (projectId) {
    await assertProjectVisible(projectId, req.user!);
    // Read-through cache for the whole enriched list; the visibility assertion stays outside the cache (what's cached is data, not authorization results)
    rows = await cache.wrap(casesForProjectKey(projectId), CASES_LIST_TTL_MS, async () =>
      mapCaseRows(await loadProjectCaseRows(projectId)),
    );
  } else if (groupId) {
    const g = await db.select().from(groups).where(eq(groups.id, groupId)).limit(1);
    if (!g[0]) throw new HttpError(404, 'not_found', 'group not found');
    await assertProjectVisible(g[0].projectId, req.user!);
    rows = await mapCaseRows(await db.select().from(testCases).where(eq(testCases.groupId, groupId)));
  } else {
    // No-param branch: filter by visible projects
    const visiblePids = await visibleProjectIds(req.user!);
    const gs = visiblePids.length
      ? await db.select().from(groups).where(inArray(groups.projectId, visiblePids))
      : [];
    const gids = gs.map((g) => g.id);
    rows = await mapCaseRows(gids.length
      ? (await db.select().from(testCases).where(inArray(testCases.groupId, gids)))
      : []);
  }
  if (priority) rows = rows.filter((r) => r.priority === priority);
  // scenarioId filter: 'none' matches scenarioId IS NULL; a UUID matches a concrete scenario
  if (scenarioId) {
    rows = scenarioId === 'none'
      ? rows.filter((r) => r.scenarioId == null)
      : rows.filter((r) => r.scenarioId === scenarioId);
  }
  if (versionIds.length > 0) {
    const vset = new Set(versionIds);
    rows = rows.filter((r) => r.versionId != null && vset.has(r.versionId));
  }
  // Only unsolidified: has steps and none solidified (cases without steps don't count as "unsolidified")
  if (solidified === 'none') {
    rows = rows.filter((r) => r.stepsTotal > 0 && r.stepsCompiled === 0);
  }
  // Execution-result bucket filter (after cache, JS filter): matches rows whose latest-run bucket is selected
  if (lastRunValues.length > 0) {
    const buckets = new Set(lastRunValues);
    rows = rows.filter((r) => {
      const b = lastRunBucket(r);
      return b !== null && buckets.has(b);
    });
  }
  res.json(rows);
});

casesRoute.post('/', async (req, res) => {
  const body = CreateBody.parse(req.body);
  const pid = await groupProjectId(body.groupId);
  if (!pid) throw new HttpError(404, 'not_found', 'group not found');
  await assertProjectVisible(pid, req.user!);
  // versionId is required: every frontend entry passes the version explicitly, there is no default-version fallback; if passed it must belong to the same project
  const versionId = body.versionId;
  if (!versionId) throw new HttpError(400, 'version_required', 'versionId is required');
  const { projectId: vp } = await assertVersionVisible(versionId, req.user!);
  if (vp !== pid) throw new HttpError(400, 'version_mismatch', 'version does not belong to this project');
  res.json(await createCase({ ...body, versionId, createdByUserId: req.user!.userId }));
});

casesRoute.get('/:id', async (req, res) => {
  await assertCaseVisible(req.params.id!, req.user!);
  const detail = await getCaseDetail(req.params.id!);
  if (!detail) throw new HttpError(404, 'not_found', 'case not found');
  res.json(detail);
});

casesRoute.patch('/:id', async (req, res) => {
  const body = PatchBody.parse(req.body);
  await assertCaseVisible(req.params.id!, req.user!);
  if (body.groupId !== undefined) {
    // The move target group must be visible too
    const pid = await groupProjectId(body.groupId);
    if (!pid) throw new HttpError(404, 'not_found', 'group not found');
    await assertProjectVisible(pid, req.user!);
  }
  if (body.defaultEnvId !== undefined && body.defaultEnvId !== null) {
    const { assertEnvironmentVisible } = await import('../services/projectAccess.js');
    await assertEnvironmentVisible(body.defaultEnvId, req.user!);
  }
  if (body.datasetId !== undefined && body.datasetId !== null) {
    const { assertDatasetVisible } = await import('../services/projectAccess.js');
    await assertDatasetVisible(body.datasetId, req.user!);
  }
  // Platform switch validation (2026-11-17): the mobile / desktop device now lives inside the environment.
  // Switching to mobile / desktop requires an environment that actually carries such an object;
  // switching to web clears the device references.
  //
  // The device refs are scoped to the bound environment (the reference key is the object's label):
  //  - changing the environment clears a ref the request does not re-supply — the label may not exist there any more;
  //  - a ref that IS supplied must name an object of the matching type in the bound environment.
  // `enabled` is deliberately not checked here — it is a runtime condition that can flip at any time;
  // the desktop engine rejects a disabled device at execution time.
  const existingRow = (await db.select({ defaultEnvId: testCases.defaultEnvId })
    .from(testCases).where(eq(testCases.id, req.params.id!)).limit(1))[0];
  if (!existingRow) throw new HttpError(404, 'not_found', 'case not found');
  const existingEnvId = existingRow.defaultEnvId ?? null;
  const nextEnvId = body.defaultEnvId !== undefined ? body.defaultEnvId : existingEnvId;
  if (body.defaultEnvId !== undefined && body.defaultEnvId !== existingEnvId) {
    // Environment changed: a ref that is not re-supplied no longer names anything in the new environment.
    if (body.mobileServiceRef === undefined) body.mobileServiceRef = null;
    if (body.desktopServiceRef === undefined) body.desktopServiceRef = null;
  }
  if (body.platform !== undefined) {
    if (body.platform === 'mobile') {
      if (!nextEnvId || !(await environmentHasObject(nextEnvId, 'mobile'))) {
        throw new HttpError(400, 'mobile_config_required', 'mobile case requires an environment with a mobile device object');
      }
      body.desktopServiceRef = null;
    } else if (body.platform === 'desktop') {
      if (!nextEnvId || !(await environmentHasObject(nextEnvId, 'desktop'))) {
        throw new HttpError(400, 'desktop_config_required', 'desktop case requires an environment with a desktop device object');
      }
      body.mobileServiceRef = null;
      body.appRef = null;
    } else {
      // platform=web: clear the device references so a web case carries no device config
      body.mobileServiceRef = null;
      body.desktopServiceRef = null;
      body.appRef = null;
    }
  }
  // A surviving ref must name an object of the matching type in the bound environment.
  // Two distinct causes, two distinct messages: the environment carries no such device at all,
  // or it carries devices but not the one the request named.
  if (body.mobileServiceRef) {
    if (!nextEnvId) {
      throw new HttpError(400, 'mobile_config_required', 'mobile case requires an environment with a mobile device object');
    }
    if (!(await environmentHasObject(nextEnvId, 'mobile', body.mobileServiceRef))) {
      throw new HttpError(400, 'mobile_config_required', `mobile case requires a mobile device object named "${body.mobileServiceRef}" in the bound environment`);
    }
  }
  if (body.desktopServiceRef) {
    if (!nextEnvId) {
      throw new HttpError(400, 'desktop_config_required', 'desktop case requires an environment with a desktop device object');
    }
    if (!(await environmentHasObject(nextEnvId, 'desktop', body.desktopServiceRef))) {
      throw new HttpError(400, 'desktop_config_required', `desktop case requires a desktop device object named "${body.desktopServiceRef}" in the bound environment`);
    }
  }
  // scenario matching / env ownership / tag org checks are enforced by the service as fallback
  res.json(await updateCase(req.params.id!, body));
});

/** Whether the bound environment carries an object of the given type — optionally the one named by `label`
 *  (a mobile / desktop ref stores the object's label, so a supplied ref must resolve inside this environment). */
async function environmentHasObject(environmentId: string, objectType: 'mobile' | 'desktop', label?: string): Promise<boolean> {
  const conditions = [
    eq(environmentObjects.environmentId, environmentId),
    eq(environmentObjects.objectType, objectType),
  ];
  if (label !== undefined) conditions.push(eq(environmentObjects.label, label));
  const rows = await db.select({ id: environmentObjects.id })
    .from(environmentObjects)
    .where(and(...conditions));
  return rows.length > 0;
}

async function copyOneCase(caseId: string, targetGroupId: string, targetVersionId: string | null, user: NonNullable<Express.Request['user']>): Promise<unknown> {
  const src = (await db.select().from(testCases).where(eq(testCases.id, caseId)))[0];
  if (!src) throw new HttpError(404, 'not_found', 'case not found');
  // Source case and the target group's project must both be visible
  await assertCaseVisible(caseId, user);
  const targetGroup = (await db.select().from(groups).where(eq(groups.id, targetGroupId)))[0];
  if (targetGroup) await assertProjectVisible(targetGroup.projectId, user);
  // targetVersionId omitted → copy within the same version; otherwise it must belong to targetGroup.projectId
  if (targetVersionId) {
    const { projectId: vp } = await assertVersionVisible(targetVersionId, user);
    if (targetGroup && vp !== targetGroup.projectId) throw new HttpError(400, 'version_mismatch', 'version does not belong to target project');
  }
  return copyCaseCore({ caseId, targetGroupId, targetVersionId }, user.userId);
}

casesRoute.post('/:id/copy', async (req, res) => {
  const body = z.object({ targetGroupId: z.string().uuid(), targetVersionId: z.string().uuid().optional() }).parse(req.body);
  const g = await db.select().from(groups).where(eq(groups.id, body.targetGroupId));
  if (g.length === 0) throw new HttpError(404, 'not_found', 'group not found');
  await assertProjectVisible(g[0]!.projectId, req.user!);
  res.json(await copyOneCase(req.params.id!, body.targetGroupId, body.targetVersionId ?? null, req.user!));
});

casesRoute.post('/copy', async (req, res) => {
  const body = z.object({
    caseIds: z.array(z.string().uuid()).min(1),
    targetGroupId: z.string().uuid(),
    targetVersionId: z.string().uuid().optional(),
  }).parse(req.body);
  const g = await db.select().from(groups).where(eq(groups.id, body.targetGroupId));
  if (g.length === 0) throw new HttpError(404, 'not_found', 'group not found');
  await assertProjectVisible(g[0]!.projectId, req.user!);
  for (const id of body.caseIds) {
    await copyOneCase(id, body.targetGroupId, body.targetVersionId ?? null, req.user!);
  }
  res.json({ count: body.caseIds.length });
});

casesRoute.delete('/:id', async (req, res) => {
  await assertCaseVisible(req.params.id!, req.user!);
  await deleteCase(req.params.id!);
  res.json({ ok: true });
});

casesRoute.post('/batch-delete', async (req, res) => {
  const body = z.object({ caseIds: z.array(z.string().uuid()).min(1) }).parse(req.body);
  // Same as single delete: validate visibility one by one first, violations 404 immediately
  for (const id of body.caseIds) {
    await assertCaseVisible(id, req.user!);
  }
  // Project ownership is resolved before deletion (the group chain breaks after row deletion)
  const owners = await db.select({ groupId: testCases.groupId }).from(testCases).where(inArray(testCases.id, body.caseIds));
  const deleted = await db
    .delete(testCases)
    .where(inArray(testCases.id, body.caseIds))
    .returning({ id: testCases.id });
  const pids = new Set(await Promise.all(owners.map((o) => groupProjectId(o.groupId))));
  await Promise.all([...pids].map((pid) => invalidateCasesCache(pid)));
  res.json({ count: deleted.length });
});

casesRoute.post('/batch-status', async (req, res) => {
  const body = z
    .object({
      caseIds: z.array(z.string().uuid()).min(1),
      status: CaseStatusEnum,
    })
    .parse(req.body);
  // Same as batch-delete: validate visibility one by one first, violations 404 immediately
  for (const id of body.caseIds) {
    await assertCaseVisible(id, req.user!);
  }
  const updated = await db
    .update(testCases)
    .set({ status: body.status, updatedAt: new Date() })
    .where(inArray(testCases.id, body.caseIds))
    .returning({ id: testCases.id, groupId: testCases.groupId });
  const pids = new Set(await Promise.all(updated.map((u) => groupProjectId(u.groupId))));
  await Promise.all([...pids].map((pid) => invalidateCasesCache(pid)));
  res.json({ count: updated.length });
});
