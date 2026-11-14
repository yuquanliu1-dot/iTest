/**
 * Forensics tools (pi chain): repo_read (read-only code reading).
 *
 * - repo_read: the channel implementation fully reuses createRepoReadChannel (assertInCwd sandbox
 *   + realpath + rg timeout + 6000-char cap + session-level quota all closed inside the channel);
 *   mounted only for sessions with a code commit scope.
 *   (sql_probe moved to the shared pi/browser-tools module; re-exported here for the assembly.)
 */
import { defineTool } from '@earendil-works/pi-coding-agent';
import { Type } from '@earendil-works/pi-ai';
import { EXPLORATION_MAX_REPO_READS } from '../../../execute/explorationPrompt.js';
import type { RepoReadRequest, RepoReadResult } from '../../../execute/aiTask.js';
import { toolErr, toolOk } from '../../browser-tools/result.js';
import { createSqlProbeTool } from '../../browser-tools/sqlProbe.js';

export { createSqlProbeTool };
export type { SqlProbeEnv } from '../../browser-tools/sqlProbe.js';

export function createRepoReadTool(deps: {
  channel: (req: RepoReadRequest) => Promise<RepoReadResult>;
  /** Shown when a diff is viewable (with no commit scope the diff op is always rejected by the channel). */
  hasDiff: boolean;
}) {
  return defineTool({
    name: 'repo_read',
    label: 'repo_read',
    description: `只读查看被测系统的源码（read/grep/ls/diff），本会话上限 ${EXPLORATION_MAX_REPO_READS} 次。读码是取证手段不是探索主路径——源码结论仍要回页面验证。未解析提交范围时 diff 不可用（read/grep/ls 始终可用）。`,
    promptGuidelines: ['先 grep 定位再 read 片段，不要按目录乱翻；别停在第一个命中——沿调用链向上追到源头（谁传入/谁调用/谁没校验），症状点≠根因；源码里的密钥/凭据/内部地址不要写进 finding'],
    parameters: Type.Object({
      op: Type.Union([Type.Literal('read'), Type.Literal('grep'), Type.Literal('ls'), Type.Literal('diff')], { description: '操作' }),
      path: Type.Optional(Type.String({ description: '仓库内相对路径（目录或文件）' })),
      pattern: Type.Optional(Type.String({ description: 'grep 搜索词' })),
      maxLines: Type.Optional(Type.Number({ description: 'read/grep 返回行数上限（≤200）' })),
      offset: Type.Optional(Type.Number({ description: 'read 起始行（0 起）' })),
    }),
    executionMode: 'sequential',
    execute: async (_toolCallId, params) => {
      const cleanPath = params.path?.trim().slice(0, 300) || undefined;
      const cleanPattern = params.pattern?.trim().slice(0, 200) || undefined;
      const maxLines = Math.min(Math.max(1, Math.round(params.maxLines ?? 200)), 200);
      const offset = Math.max(0, Math.round(params.offset ?? 0));
      let req: RepoReadRequest;
      if (params.op === 'read') {
        if (!cleanPath) return toolErr('read 需要 path', 'repo_read: error read 需要 path。');
        req = { op: 'read', path: cleanPath, offset, maxLines };
      } else if (params.op === 'grep') {
        if (!cleanPattern) return toolErr('grep 需要 pattern', 'repo_read: error grep 需要 pattern。');
        req = { op: 'grep', pattern: cleanPattern, ...(cleanPath ? { path: cleanPath } : {}), maxLines };
      } else if (params.op === 'ls') {
        req = { op: 'ls', ...(cleanPath ? { path: cleanPath } : {}) };
      } else {
        req = { op: 'diff', ...(cleanPath ? { path: cleanPath } : {}) };
      }
      const r = await deps.channel(req);
      if (!r.ok) {
        return toolErr(`读取失败：${r.error.slice(0, 120)}`, `repo_read ${params.op}: error ${r.error}`);
      }
      const head = params.op === 'diff' && deps.hasDiff ? '本次改动 diff：\n' : '';
      return toolOk(
        `${params.op} ${cleanPath ?? ''} 命中 ${r.content.length} 字符`.trim(),
        `repo_read ${params.op} ${cleanPath ?? ''}: ok\n${head}${r.content}`,
      );
    },
  });
}
