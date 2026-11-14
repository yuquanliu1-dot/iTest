/**
 * http_probe (pi chain): trial-fire ONE real HTTP request scoped to the environment origin,
 * for in-chat case authoring (security/header/transport-layer scenarios the browser tools
 * cannot express). Returns status/headers/body-snippet plus a ready-made compiledStep JSON
 * (shared zod HttpRequestAction shape) the agent can carry verbatim into a staged case.
 *
 * Design notes:
 * - Scope gate FIRST (same gate as navigate): the allowed-origin whitelist is read from the
 *   shared ToolDeps object at EXECUTE time — bootstrap reassigns deps.scopeOrigins (new array),
 *   so this module must never capture the array at construction time (aliasing trap).
 * - Session cookies: forwarded by default from the assistant browser's login state via the
 *   injected cookiesFor callback; skipped when the caller wrote an explicit Cookie header.
 *   The compiledStep never bakes cookie values in — forwarding is expressed via
 *   carryLoginState:true so the replayed case picks up fresh cookies at run time.
 * - NO assertion field in compiledStep: per the guide discipline the agent writes assertions
 *   from the OBSERVED response (never imagined); transport-layer failure surfaces a hint about
 *   allowTransportFailure for cases that expect the SUT to reject at the transport layer.
 * - Transport uses rawRequest (node:http): undici fetch silently drops protected headers
 *   (Host injection probes would never go out — prod228-proven).
 *
 * Iron law (shared across the pi tool layer): tools never throw; executionMode:'sequential'.
 */
import { defineTool } from '@earendil-works/pi-coding-agent';
import { Type } from '@earendil-works/pi-ai';
import { scopeViolationReason } from '../../execute/gates.js';
import { rawRequest } from '../../execute/httpRequest.js';
import { toolErr, toolOk } from './result.js';
import type { ToolDeps } from './observe.js';

/** Response body snippet cap (the probe is for reading, not for mirroring the whole payload). */
const BODY_SNIPPET_MAX = 16 * 1024;
/** Rendered header lines / per-value caps: the result must stay readable, set-cookie storms included. */
const HEADER_LINES_MAX = 30;
const HEADER_VALUE_MAX = 200;

/** Allowed methods: the same set as the shared HttpRequestAction zod (replay validation would reject others). */
const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);

export function createHttpProbeTool(toolsDeps: ToolDeps, cookiesFor: (url: string) => Promise<string | null>) {
  return defineTool({
    name: 'http_probe',
    label: 'http_probe',
    description:
      '对被测系统发起一次真实 HTTP 请求（仅限环境 origin 内），返回状态码/响应头/响应体片段，并给出可直接携带进用例的 compiledStep 机械步骤。适合浏览器工具表达不了的接口类场景（Host 头注入、传输层拒绝、接口鉴权）。默认带登录态 Cookie。',
    promptGuidelines: [
      '断言不要臆造：先看 probe 返回的真实响应，再据观察结果在 compiledStep 上补写 assertion（状态码/响应体包含等）',
      '若用例期望的是「传输层拒绝」（连接被拒/超时/无响应），须在 assertion 里加 allowTransportFailure:true，否则该步恒判失败',
      '仅在浏览器动作无法覆盖的接口场景使用；页面交互仍走 click/fill 等浏览器工具',
    ],
    parameters: Type.Object({
      url: Type.String({ description: '请求地址（绝对地址，限被测环境 origin 内）' }),
      method: Type.Optional(Type.String({ description: 'HTTP 方法，缺省 GET（GET/POST/PUT/PATCH/DELETE/HEAD/OPTIONS）' })),
      headers: Type.Optional(
        Type.Array(
          Type.Object({
            key: Type.String({ description: '头名' }),
            value: Type.String({ description: '头值' }),
          }),
          { description: '自定义请求头' },
        ),
      ),
      body: Type.Optional(Type.String({ description: '请求体原文（POST/PUT 等）' })),
      useSessionCookies: Type.Optional(
        Type.Boolean({ description: '是否转发浏览器登录态 Cookie（缺省 true；显式写了 Cookie 头时自动跳过）' }),
      ),
    }),
    executionMode: 'sequential',
    execute: async (_toolCallId, params) => {
      const url = params.url.trim();
      // Scope gate first — read the whitelist from the deps OBJECT at call time (see file header).
      const reason = scopeViolationReason(url, toolsDeps.scopeOrigins);
      if (reason) {
        return toolErr(
          `越界被拒：${reason}`,
          `http_probe ${url}: error 请求范围被拒（${reason}）。http_probe 只能探测被测环境 origin 内的地址。`,
        );
      }
      const method = (params.method ?? 'GET').trim().toUpperCase();
      if (!METHODS.has(method)) {
        return toolErr(
          `method 非法：${method}`,
          `http_probe: error method 非法（${method}）。只接受 GET/POST/PUT/PATCH/DELETE/HEAD/OPTIONS。`,
        );
      }
      const userHeaders = (params.headers ?? []).filter((h) => typeof h.key === 'string' && h.key.trim());
      const hasExplicitCookie = userHeaders.some((h) => h.key.trim().toLowerCase() === 'cookie');
      const wantSessionCookies = params.useSessionCookies !== false && !hasExplicitCookie;
      let cookieHeader: string | null = null;
      if (wantSessionCookies) {
        cookieHeader = await cookiesFor(url);
      }
      const sendHeaders: Record<string, string> = {};
      for (const h of userHeaders) sendHeaders[h.key.trim()] = h.value;
      if (cookieHeader) sendHeaders['Cookie'] = cookieHeader;

      let r;
      try {
        r = await rawRequest({
          url,
          method,
          headers: sendHeaders,
          ...(params.body !== undefined ? { body: params.body } : {}),
          timeoutMs: 10_000,
        });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return toolErr(
          `请求失败（传输层）：${msg.slice(0, 120)}`,
          `http_probe ${method} ${url}: error ${msg.slice(0, 200)}。若用例期望的就是传输层拒绝（连接被拒/超时/无响应），在 compiledStep 的 assertion 里加 allowTransportFailure:true；否则确认地址可达（浏览器里能否打开同地址）。`,
        );
      }
      const headerLines = Object.entries(r.headers)
        .slice(0, HEADER_LINES_MAX)
        .map(([k, v]) => `${k}: ${(Array.isArray(v) ? v.join(', ') : (v ?? '')).slice(0, HEADER_VALUE_MAX)}`);
      const bodySnippet = r.body.slice(0, BODY_SNIPPET_MAX);
      const text = [
        `HTTP ${r.status} ${r.statusText}`.trimEnd(),
        ...headerLines,
        '',
        bodySnippet || '（响应体为空）',
        ...(r.body.length > BODY_SNIPPET_MAX ? [`（响应体超长，已截断至 ${BODY_SNIPPET_MAX} 字符）`] : []),
      ].join('\n');
      // Ready-made mechanical step for stage_case: shared zod HttpRequestAction shape, NO assertion —
      // the agent adds one from the observed response above (guide discipline). Cookie values never
      // enter the step; session-cookie forwarding is carried by carryLoginState instead.
      const compiledStep = {
        kind: 'httpRequest' as const,
        method,
        url,
        headers: userHeaders.map((h) => ({ key: h.key.trim(), value: h.value })),
        ...(params.body !== undefined ? { body: params.body } : {}),
        timeoutMs: 10_000,
        carryLoginState: cookieHeader !== null,
      };
      return toolOk(
        `HTTP ${r.status}｜${r.body.length} 字符`,
        `${text}\n\ncompiledStep（升格用例可直接原样携带；断言请基于上面观察到的响应补写，不要臆造）：\n${JSON.stringify(compiledStep)}`,
      );
    },
  });
}
