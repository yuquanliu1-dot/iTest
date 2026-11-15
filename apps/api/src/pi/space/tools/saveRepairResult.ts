/** save_repair_result: repair-thread-only — persists one case's repair verdict into case_repairs.
 *  Registered only on threads with purpose='repair' (buildSpaceTools gate). status='fixed' is the only path
 *  that touches real tables: capture a raw pre-repair snapshot → preflight the staged case-ops → apply them →
 *  clear staging. Verified-only (replayVerified must be true) per the product decision "validation passes before
 *  it is automatically persisted"; the snapshot enables one-click rollback from the UI.
 *  execute never throws — every failure returns ok:false so the repair session keeps running. */
import { Type } from '@earendil-works/pi-ai';
import { z } from 'zod';
import { and, asc, eq, inArray } from 'drizzle-orm';
import { db } from '../../../db/client.js';
import { aiStageCaseOps, caseRepairs, testCases, testSteps } from '../../../db/schema.js';
import { invalidateCasesCacheForCase } from '../../../services/cases.service.js';
import { applyCaseOp, preflightCaseOps } from './case-ops-tools.js';
import { deleteStaged } from './stage-tools.js';
import type { ToolExecutor } from '../../tools.js';
import type { SpaceToolsContext } from './context.js';

const Args = z.object({
  repairId: z.string().uuid(),
  status: z.enum(['fixed', 'no_fix', 'failed']),
  category: z.enum(['system_defect', 'case_issue', 'environment', 'other']),
  summary: z.string().min(1).max(4000),
  evidence: z.array(z.object({
    file: z.string().min(1),
    lines: z.string().max(40).optional(),
    note: z.string().max(500).optional(),
  })).max(20).optional(),
  /** Required true for fixed — the ops were applied AND a real-browser replay of the fixed case passed. */
  replayVerified: z.boolean().optional(),
  /** Staged case_op localIds actually applied (required non-empty for fixed; drives the server-side apply + rollback scope). */
  appliedOpLocalIds: z.array(z.string().min(1)).max(50).optional(),
  verifyNotes: z.string().max(4000).optional(),
}).superRefine((v, refine) => {
  if (v.status === 'fixed' && v.replayVerified !== true) {
    refine.addIssue({ code: z.ZodIssueCode.custom, path: ['replayVerified'], message: 'status=fixed 必须 replayVerified=true（回放验证通过才允许落库）' });
  }
  if (v.status === 'fixed' && (!v.appliedOpLocalIds || v.appliedOpLocalIds.length === 0)) {
    refine.addIssue({ code: z.ZodIssueCode.custom, path: ['appliedOpLocalIds'], message: 'status=fixed 必须给出 appliedOpLocalIds（实际应用的暂存修改）' });
  }
});

/** Hard server-side gate mirroring the repair prompt: minimal-fix ops only. Anything wider (delete/move/delete_step,
 *  update_case beyond url/expectedOutcome) would either destroy the case or leave diffs the url/expectedOutcome
 *  snapshot restore cannot undo. */
const BANNED_OP_ACTIONS = new Set(['delete_case', 'move_case', 'delete_step']);
const ALLOWED_UPDATE_CASE_PATCH_KEYS = new Set(['url', 'expectedOutcome']);

export function buildSaveRepairResultTool(ctx: SpaceToolsContext): ToolExecutor {
  return {
    name: 'save_repair_result',
    description:
      '保存一个用例的自愈结论(每个用例恰好调用一次)。修好并回放验证通过:status=fixed + replayVerified=true + appliedOpLocalIds(暂存修改的 localId),修改会立即落到真实用例并保留修复前快照;系统缺陷不改用例:status=no_fix + 代码证据;两轮修复仍失败:status=failed 并注明原因。',
    parameters: Type.Object({
      repairId: Type.String({ description: '用例清单里的 repairId' }),
      status: Type.Union([Type.Literal('fixed'), Type.Literal('no_fix'), Type.Literal('failed')]),
      category: Type.Union([
        Type.Literal('system_defect'), Type.Literal('case_issue'),
        Type.Literal('environment'), Type.Literal('other'),
      ]),
      summary: Type.String({ description: '修复结论/分诊描述' }),
      evidence: Type.Optional(Type.Array(Type.Object({
        file: Type.String(), lines: Type.Optional(Type.String()), note: Type.Optional(Type.String()),
      }), { maxItems: 20 })),
      replayVerified: Type.Optional(Type.Boolean({ description: '修复后真实浏览器回放是否验证通过;fixed 必填 true' })),
      appliedOpLocalIds: Type.Optional(Type.Array(Type.String(), { maxItems: 50, description: '实际应用的 stage_case_op 暂存项 localId;fixed 必填' })),
      verifyNotes: Type.Optional(Type.String({ description: '回放验证说明(改了什么/验证了什么)' })),
    }),
    promptGuidelines: [
      '每个用例恰好调用一次;status=timeout 是系统保留值,禁止使用。',
      'fixed 必须先真实回放验证通过再调用;no_fix(系统缺陷)必须给至少一条 evidence(代码仓 file:line);failed 注明失败原因。',
    ],
    execute: async (input) => {
      let v: z.infer<typeof Args>;
      try {
        v = Args.parse(input);
      } catch (e) {
        if (e instanceof z.ZodError) {
          return { ok: false, error: `参数不合法:${e.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')}` };
        }
        throw e;
      }
      const row = (await db.select().from(caseRepairs).where(eq(caseRepairs.id, v.repairId)).limit(1))[0];
      if (!row) return { ok: false, error: `repairId 不存在: ${v.repairId}` };
      if (row.threadId !== ctx.threadId) return { ok: false, error: '该 repairId 不属于当前修复线程' };
      if (row.status !== 'queued' && row.status !== 'running') {
        return { ok: false, error: `该用例已落库结论(${row.status}),不能重复保存` };
      }
      const caseRow = (await db.select({ versionId: testCases.versionId }).from(testCases).where(eq(testCases.id, row.caseId)).limit(1))[0];
      if (!caseRow) return { ok: false, error: '用例已被删除,无法保存修复结论' };
      if (caseRow.versionId !== row.versionId) return { ok: false, error: '用例不属于修复批次所在版本' };

      let beforeSnapshot: unknown = undefined;
      if (v.status === 'fixed') {
        const localIds = v.appliedOpLocalIds!;
        const staged = await db.select().from(aiStageCaseOps)
          .where(and(eq(aiStageCaseOps.threadId, ctx.threadId), inArray(aiStageCaseOps.localId, localIds)));
        const stagedById = new Map(staged.map((s) => [s.localId, s]));
        const missing = localIds.filter((id) => !stagedById.has(id));
        if (missing.length > 0) return { ok: false, error: `以下暂存修改不存在(可能已被应用或清空): ${missing.join(', ')}` };

        const ops: Array<{ localId: string; op: string; payload: unknown; summary?: string | null }> = [];
        for (const id of localIds) {
          const s = stagedById.get(id)!;
          const payload = s.payload;
          const action = (typeof payload === 'object' && payload !== null ? (payload as Record<string, unknown>).action : undefined);
          if (typeof action !== 'string' || BANNED_OP_ACTIONS.has(action)) {
            return { ok: false, error: `暂存修改 ${id} 的动作 ${String(action)} 不允许用于自愈(禁止 delete_case/move_case/delete_step)` };
          }
          if (action === 'update_case') {
            const patch = (typeof payload === 'object' && payload !== null ? (payload as Record<string, unknown>).patch : undefined);
            const patchKeys = Object.keys((typeof patch === 'object' && patch !== null ? patch : {}) as Record<string, unknown>);
            const illegal = patchKeys.filter((k) => !ALLOWED_UPDATE_CASE_PATCH_KEYS.has(k));
            if (illegal.length > 0) {
              return { ok: false, error: `暂存修改 ${id} 的 update_case 只允许改 url/expectedOutcome,越界字段: ${illegal.join(', ')}` };
            }
          }
          const caseIdInPayload = (typeof payload === 'object' && payload !== null ? (payload as Record<string, unknown>).caseId : undefined);
          if (caseIdInPayload !== row.caseId) {
            return { ok: false, error: `暂存修改 ${id} 指向别的用例,与本次自愈不一致` };
          }
          ops.push({ localId: id, op: action, payload, summary: s.summary ?? null });
        }

        // Raw-row snapshot BEFORE any write: straight from test_cases/test_steps (NOT the sanitized getCaseDetail
        // view) so `__ITEST_*` secret placeholders survive and rollback reinserts them byte-for-byte.
        const snapCase = (await db.select().from(testCases).where(eq(testCases.id, row.caseId)).limit(1))[0];
        const snapSteps = await db.select().from(testSteps).where(eq(testSteps.caseId, row.caseId)).orderBy(asc(testSteps.order));
        beforeSnapshot = { case: snapCase, steps: snapSteps };

        try {
          await preflightCaseOps(ops, ctx);
          for (const op of ops) {
            await applyCaseOp(op.op, op.payload, ctx);
          }
        } catch (e) {
          // Preflight/apply failure keeps the staging rows (UPSERT is idempotent) so the AI can fix and retry
          // in the same turn — same semantics as the stage/save persistence path.
          const msg = e instanceof Error ? e.message : String(e);
          return { ok: false, error: `落库失败,暂存修改已保留可重试: ${msg}` };
        }
        await deleteStaged(ctx.threadId, ['case_op'], localIds);
        for (const id of localIds) {
          ctx.emit({ type: 'stage', kind: 'case_op', id, action: 'remove' });
        }
      }

      await db.update(caseRepairs).set({
        status: v.status,
        category: v.category,
        result: { ...v, savedAt: new Date().toISOString() },
        error: null,
        finishedAt: new Date(),
        ...(v.status === 'fixed' ? { appliedAt: new Date(), beforeSnapshot } : {}),
      }).where(eq(caseRepairs.id, v.repairId));
      // The case list's repairing/fixed badge reads through the 30s project cache — invalidate so it flips immediately
      await invalidateCasesCacheForCase(row.caseId);
      return { ok: true, data: `已保存 ${row.caseId.slice(0, 8)} 的自愈结论(${v.status}/${v.category})` };
    },
  };
}
