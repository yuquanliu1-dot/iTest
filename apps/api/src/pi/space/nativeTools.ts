/**
 * Native pi tool definitions mounted on space threads alongside the ToolExecutor-based tools
 * (session.ts wraps executors from `rawTools` into defineTool inside createSpaceSessionFactory; this module returns native definitions
 * directly so tools can return image blocks — same shape the exploration runner uses).
 * The authoring browser toolset lands in a later task; this file is the mount seam.
 */
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { SpaceToolsContext } from './tools/context.js';

export function buildSpaceNativeTools(_ctx: SpaceToolsContext): ToolDefinition[] {
  return [];
}
