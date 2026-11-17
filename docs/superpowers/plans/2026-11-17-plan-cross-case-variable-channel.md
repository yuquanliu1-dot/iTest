# Plan-Level Cross-Case Variable Channel Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let a case that runs earlier in an execution plan hand the runtime facts it captured (an order number, a generated record id, a token from an API response) to a later case in the same plan run — across group boundaries and across execution ends (desktop captures → web consumes).

**Architecture:** One in-memory table per plan run (`PlanVarScope`: `name → value` + `name → producing case title`). Every value a case captures at runtime (`extract`, `httpRequest.saveAs`, `runCommand.saveAs`) is recorded on that step's result (`ExecStepResult.capturedVars`); after a case **passes**, the plan runner merges its captures into the table; before the next case runs, the table is merged into that case's initial variables (lowest precedence: dataset row columns and the reserved `web_<name>` system variables still win). The table lives only for the lifetime of one plan run — no table, no column, no migration. When a consuming case references a variable that was never produced, the `var-missing` message gains a "the plan variable was never produced" note listing what the plan *did* produce.

**Tech Stack:** TypeScript (Node 22 ESM), drizzle/pg, vitest + testcontainers Postgres, playwright-core (mocked in unit tests), React + i18next.

**Spec:** `docs/superpowers/specs/2026-11-17-plan-cross-case-variable-channel-design.md` (approved).

---

## Conventions for every task

- Run API tests from `apps/api`: `cd /Users/lyq/workdir/codedev/iTest/apps/api && npx vitest run test/<file>.test.ts`. Expected tail for a green run: `Test Files  1 passed` / `Tests  N passed`.
- Typecheck: `cd /Users/lyq/workdir/codedev/iTest/apps/api && pnpm typecheck` (web: `cd /Users/lyq/workdir/codedev/iTest/apps/web && pnpm typecheck`).
- Web tests: `cd /Users/lyq/workdir/codedev/iTest/apps/web && npx vitest run src/components/report/<file>.test.tsx`.
- **Parallel-session discipline:** other sessions have WIP in this repo (notably `apps/web/src/pages/Explorations.tsx`, its `.test.tsx`, and the two `explorations` i18n locale files). `git add` ONLY the files listed in the task. Never `git add -A` / `git add .`.
- Comments in code are written in English (repo discipline). User-facing error strings stay Chinese (they are model/UI-facing copy, same as the rest of the tool layer). Server log lines for the new channel stay Chinese (same neighbourhood as `cdp.ts`).
- No schema change (no new table, no new column, no migration). No new DSL field.

### One deviation from the spec (decided before implementation)

The spec's §4.2 precedence table reads *dataset row variables > `web_<name>` > plan variables*. The implementation keeps **today's** rule instead: `web_<name>` system variables override same-named dataset columns (`runCase.ts:393-398` builds the web vars on top of the row vars on purpose — `web_` is the reserved system prefix). Plan variables are added at the **bottom**, so the final order is:

```
web_<name> (system)  >  dataset row column  >  plan variable
```

Reason: changing the `web_` vs dataset-column order would be an unrelated behavior change to existing single-case and dataset runs; the spec's intent (plan variables are the most generic source and lose to everything else) is preserved. Everything else in the spec is implemented as written.

---

## File structure

| File | Responsibility |
| --- | --- |
| `apps/api/src/execute/planVars.ts` (new) | Pure logic for the plan-level variable table: the `PlanVarScope` type, initial-variable merging (precedence), capture aggregation, merge-into-table (reserved prefix + overwrite logging), and the missing-variable hint text. No I/O, no DB, no engine imports. |
| `apps/api/src/execute/cdp.ts` | Execution kernel: records what each step captured (`capturedVars`), and enriches `var-missing` messages when a plan scope exists. |
| `apps/api/src/execute/engine.ts` | `EngineInput` gains `planScope` so every engine receives the same table. |
| `apps/api/src/execute/webEngine.ts` / `desktopEngine.ts` | Put `input.planScope` into the `ExecContext` they build. (`mobileEngine.ts` needs no change: it builds its variable map straight from `input.initialVars`, so it consumes plan variables automatically.) |
| `apps/api/src/execute/runCase.ts` | Merges the plan table into `initialVars`; returns the values the case captured (`producedVars`). |
| `apps/api/src/execute/runPlan.ts` | Owns the table for the lifetime of one plan run; merges a passing case's captures into it; logs overwrites. |
| `apps/web/src/components/report/ReportStepTimeline.tsx` | Renders the captured variables of a step in the report. |
| `apps/web/src/i18n/locales/{zh-CN,en-US}/reports.json` | New `capturedVars.label` key; reworded `stepNote.varUndefined`. |
| `apps/web/src/i18n/locales/{zh-CN,en-US}/cases.json` | Reworded `varUndefined` (the authoring-side variable check). |
| `apps/api/src/agent/prompts/step-dsl-spec.ts`, `apps/api/src/pi/space/tools/stage-tools.ts`, `apps/api/src/pi/space/tools/case-ops-tools.ts` | Tell the authoring AI that a variable may also come from an earlier case in the same plan. |

---

### Task 1: `planVars.ts` — the plan-level variable table (pure logic)

**Files:**
- Create: `apps/api/src/execute/planVars.ts`
- Test: `apps/api/test/plan-vars.test.ts` (new)

- [ ] **Step 1: Write the failing test**

Create `apps/api/test/plan-vars.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import {
  createPlanVarScope,
  isReservedVarName,
  mergeInitialVars,
  collectProducedVars,
  mergeProducedVars,
  missingVarHint,
} from '../src/execute/planVars.js';

/** Plan-level variable table: one table per plan run; the values captured by earlier cases are read by later cases. */

describe('planVars · initial-variable precedence', () => {
  it('system variables web_* > dataset row columns > plan variables', () => {
    const merged = mergeInitialVars({
      planVars: { orderNo: 'plan', userName: 'plan-user', web_api: 'plan-origin' },
      rowVars: { orderNo: 'row', userName: 'row-user' },
      webVars: { web_api: 'https://api.example.com' },
    });
    expect(merged).toEqual({
      orderNo: 'row',
      userName: 'row-user',
      web_api: 'https://api.example.com',
    });
  });

  it('returns undefined when all three sources are empty (keeps the "no initialVars" shape)', () => {
    expect(mergeInitialVars({})).toBeUndefined();
    expect(mergeInitialVars({ planVars: {}, rowVars: {}, webVars: {} })).toBeUndefined();
  });

  it('plan variables alone are enough to form initial variables', () => {
    expect(mergeInitialVars({ planVars: { orderNo: '8823' } })).toEqual({ orderNo: '8823' });
  });
});

describe('planVars · capture aggregation', () => {
  it('merges the values captured by multiple steps (same name: the later step wins)', () => {
    expect(
      collectProducedVars([
        { capturedVars: { orderNo: '8823' } },
        { capturedVars: { token: 'abc' } },
        { capturedVars: { orderNo: '8824' } },
        {},
      ]),
    ).toEqual({ orderNo: '8824', token: 'abc' });
  });

  it('a step without capturedVars contributes nothing', () => {
    expect(collectProducedVars([{}, {}])).toEqual({});
  });
});

describe('planVars · writing into the table', () => {
  it('writes the captured values into the table and records the source case', () => {
    const scope = createPlanVarScope();
    expect(mergeProducedVars(scope, { orderNo: '8823' }, 'create order')).toEqual(['orderNo']);
    expect(scope.values).toEqual({ orderNo: '8823' });
    expect(scope.sources).toEqual({ orderNo: 'create order' });
  });

  it('the web_ reserved prefix does not enter the table, and a log line is recorded', () => {
    const scope = createPlanVarScope();
    const logs: Array<{ level: string; msg: string }> = [];
    const written = mergeProducedVars(scope, { web_api: 'https://evil.example.com' }, 'bad case', (level, _meta, msg) => {
      logs.push({ level, msg });
    });
    expect(written).toEqual([]);
    expect(scope.values).toEqual({});
    expect(logs[0]!.level).toBe('warn');
    expect(logs[0]!.msg).toContain('web_api');
  });

  it('a same-name overwrite: the later value wins, and the log records both sources', () => {
    const scope = createPlanVarScope();
    const logs: Array<{ level: string; meta: Record<string, unknown> }> = [];
    mergeProducedVars(scope, { orderNo: '8823' }, 'create order');
    mergeProducedVars(scope, { orderNo: '9900' }, 'recreate order', (level, meta) => logs.push({ level, meta }));
    expect(scope.values.orderNo).toBe('9900');
    expect(scope.sources.orderNo).toBe('recreate order');
    expect(logs[0]!.level).toBe('info');
    expect(logs[0]!.meta.from).toBe('create order');
    expect(logs[0]!.meta.to).toBe('recreate order');
  });
});

describe('planVars · missing-variable hint', () => {
  it('appends the "not produced" note plus the list of variables this plan did produce', () => {
    const scope = createPlanVarScope();
    mergeProducedVars(scope, { userName: 'u', token: 't' }, 'login');
    const hinted = missingVarHint(scope, 'var-missing: {{orderNo}} (template="fill 订单号")');
    expect(hinted.startsWith('var-missing: {{orderNo}}')).toBe(true);
    expect(hinted).toContain('计划变量未产出');
    expect(hinted).toContain('userName, token');
    expect(hinted).toContain('{{orderNo}}');
  });

  it('lists at most 10 names; the rest is only a count', () => {
    const scope = createPlanVarScope();
    for (let i = 0; i < 12; i++) mergeProducedVars(scope, { [`v${i}`]: String(i) }, 'producer');
    const hinted = missingVarHint(scope, 'var-missing: {{v99}} (template="x")');
    expect(hinted).toContain('v9');
    expect(hinted).not.toContain('v10');
    expect(hinted).toContain('等 2 个');
  });

  it('messages that are not var-missing are returned unchanged', () => {
    const scope = createPlanVarScope();
    expect(missingVarHint(scope, 'assertText mismatch')).toBe('assertText mismatch');
  });

  it('when nothing was produced yet, the note says (无)', () => {
    const scope = createPlanVarScope();
    const hinted = missingVarHint(scope, 'var-missing: {{orderNo}} (template="x")');
    expect(hinted).toContain('（无）');
  });
});

describe('planVars · reserved prefix', () => {
  it('web_ is the reserved system prefix', () => {
    expect(isReservedVarName('web_api')).toBe(true);
    expect(isReservedVarName('orderNo')).toBe(false);
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd /Users/lyq/workdir/codedev/iTest/apps/api && npx vitest run test/plan-vars.test.ts`
Expected: FAIL — `Failed to resolve import "../src/execute/planVars.js"`.

- [ ] **Step 3: Write the implementation**

Create `apps/api/src/execute/planVars.ts`:

```ts
/**
 * Plan-level variable table — the cross-case variable channel.
 *
 * One table per plan run: the runtime facts a case captures (extract / httpRequest.saveAs / runCommand.saveAs)
 * are merged into the table after the case passes, and later cases of the same run read them as initial
 * variables. The table lives in memory for the duration of the run — no table, no column, no persistence.
 *
 * Precedence (mergeInitialVars): system variables web_<name> > dataset row columns > plan variables.
 * The reserved web_ prefix keeps the precedence it has today (runCase.ts builds the web vars on top of
 * the dataset row vars); plan variables sit at the bottom because they are the most generic facts.
 */

export interface PlanVarScope {
  /** Variable name → value. Consumers read their initial variables from here. */
  values: Record<string, string>;
  /** Variable name → the title of the case that produced it. Only used to name the source in the server log when a same-name overwrite happens; it never reaches the report. */
  sources: Record<string, string>;
}

/** System-reserved variable prefix: web_<name> holds a web service origin from the environment. */
export const RESERVED_VAR_PREFIX = 'web_';

export function isReservedVarName(name: string): boolean {
  return name.startsWith(RESERVED_VAR_PREFIX);
}

export function createPlanVarScope(): PlanVarScope {
  return { values: {}, sources: {} };
}

/**
 * Merges the three variable sources into one initial-variable map.
 * Returns undefined when all three are empty (keeps today's "no initialVars" shape — the context stays without the field).
 */
export function mergeInitialVars(sources: {
  planVars?: Record<string, string>;
  rowVars?: Record<string, string>;
  webVars?: Record<string, string>;
}): Record<string, string> | undefined {
  const merged = { ...(sources.planVars ?? {}), ...(sources.rowVars ?? {}), ...(sources.webVars ?? {}) };
  return Object.keys(merged).length ? merged : undefined;
}

/** Collects the values captured by the steps of one case into one map (a later step overwrites an earlier one with the same name). */
export function collectProducedVars(steps: Array<{ capturedVars?: Record<string, string> }>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const s of steps) {
    if (!s.capturedVars) continue;
    for (const [k, v] of Object.entries(s.capturedVars)) out[k] = v;
  }
  return out;
}

export type PlanVarLog = (level: 'info' | 'warn', meta: Record<string, unknown>, msg: string) => void;

/**
 * Merges the values a case captured into the plan table and returns the names actually written.
 * Reserved-prefix names (web_*) never enter the table (they would shadow the environment's web service origin) — a log line records the skip.
 * A same-name overwrite keeps the later value (last write wins) — a log line records the old and the new source.
 */
export function mergeProducedVars(
  scope: PlanVarScope,
  produced: Record<string, string>,
  sourceTitle: string,
  log?: PlanVarLog,
): string[] {
  const written: string[] = [];
  for (const [name, value] of Object.entries(produced)) {
    if (isReservedVarName(name)) {
      log?.('warn', { name, source: sourceTitle }, `计划变量 ${name} 未进表：web_ 是系统保留前缀`);
      continue;
    }
    const previousSource = scope.sources[name];
    if (previousSource !== undefined) {
      log?.('info', { name, from: previousSource, to: sourceTitle }, `计划变量 ${name} 被覆盖（后写覆盖）`);
    }
    scope.values[name] = value;
    scope.sources[name] = sourceTitle;
    written.push(name);
  }
  return written;
}

/** Maximum number of variable names listed in the missing-variable hint; beyond that only the count is given. */
const MAX_HINT_NAMES = 10;

const VAR_MISSING_RE = /^var-missing:\s*\{\{([^}]+)\}\}/;

/**
 * Adds a "the plan variable was never produced" note to a var-missing message.
 * Only valid inside a plan run (the scope exists); a single-case execution keeps its original wording.
 */
export function missingVarHint(scope: PlanVarScope, rawMsg: string): string {
  const m = VAR_MISSING_RE.exec(rawMsg);
  if (!m) return rawMsg;
  const name = m[1]!;
  const names = Object.keys(scope.values);
  const produced = names.length
    ? `${names.slice(0, MAX_HINT_NAMES).join(', ')}${names.length > MAX_HINT_NAMES ? `，等 ${names.length - MAX_HINT_NAMES} 个` : ''}`
    : '（无）';
  return (
    `${rawMsg}\n  └ 计划变量未产出：本次计划已产出的变量：${produced}；` +
    `请确认前序用例用 extract/saveAs 捕获了 {{${name}}} 且该用例通过`
  );
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `cd /Users/lyq/workdir/codedev/iTest/apps/api && npx vitest run test/plan-vars.test.ts`
Expected: `Test Files  1 passed` / `Tests  9 passed`.

- [ ] **Step 5: Typecheck**

Run: `cd /Users/lyq/workdir/codedev/iTest/apps/api && pnpm typecheck`
Expected: no errors.

- [ ] **Step 6: Commit**

```bash
cd /Users/lyq/workdir/codedev/iTest
git add apps/api/src/execute/planVars.ts apps/api/test/plan-vars.test.ts
git commit -m "feat(api): plan-level variable table — precedence, capture aggregation, missing-variable hint"
```

---

### Task 2: `cdp.ts` — record what each step captured + enrich `var-missing`

**Files:**
- Modify: `apps/api/src/execute/cdp.ts` (import at top; `ExecStepResult` ~line 106; `ExecContext` ~line 146; `DispatchOpts` ~line 184; extract branch ~line 730; runCommand branch ~line 854; httpRequest branch ~line 890; step-loop sink reset ~line 1380; `passedResult` ~line 1480; catch block ~line 1522; `aiPassed` ~line 1606; `failedResult` ~line 1635)
- Test: `apps/api/test/execute-cdp-vars.test.ts` (new)

- [ ] **Step 1: Write the failing test**

Create `apps/api/test/execute-cdp-vars.test.ts`:

```ts
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { Page } from 'playwright-core';
import type { EnvCtx } from '../src/execute/envContext.js';

// Mock playwright-core: no real browser — the dispatcher logic is what is under test.
vi.mock('playwright-core', () => {
  const makeLocator = () => ({
    click: vi.fn().mockResolvedValue(undefined),
    fill: vi.fn().mockResolvedValue(undefined),
    press: vi.fn().mockResolvedValue(undefined),
    hover: vi.fn().mockResolvedValue(undefined),
    waitFor: vi.fn().mockResolvedValue(undefined),
    isVisible: vi.fn().mockResolvedValue(true),
    isChecked: vi.fn().mockResolvedValue(false),
    check: vi.fn().mockResolvedValue(undefined),
    uncheck: vi.fn().mockResolvedValue(undefined),
    selectOption: vi.fn().mockResolvedValue(undefined),
    innerText: vi.fn().mockResolvedValue('ORD-2048'),
    inputValue: vi.fn().mockResolvedValue('ORD-2048'),
    screenshot: vi.fn().mockResolvedValue(Buffer.from('fake-image')),
    filter: vi.fn().mockReturnThis(),
    first: vi.fn().mockReturnThis(),
    count: vi.fn().mockResolvedValue(1),
    pressSequentially: vi.fn().mockResolvedValue(undefined),
    // waitTargetEnabled's readiness probe (false = not disabled)
    evaluate: vi.fn().mockResolvedValue(false),
  });
  const page = {
    goto: vi.fn().mockResolvedValue(undefined),
    locator: vi.fn().mockReturnValue(makeLocator()),
    getByRole: vi.fn().mockReturnValue(makeLocator()),
    getByText: vi.fn().mockReturnValue(makeLocator()),
    screenshot: vi.fn().mockResolvedValue(undefined),
    waitForTimeout: vi.fn().mockResolvedValue(undefined),
    waitForLoadState: vi.fn().mockResolvedValue(undefined),
    on: vi.fn(),
    url: vi.fn(() => 'https://example.com/path'),
    evaluate: vi.fn().mockResolvedValue('登录成功'),
    keyboard: { press: vi.fn().mockResolvedValue(undefined) },
  };
  return {
    chromium: {
      launch: vi.fn().mockResolvedValue({
        newContext: () => ({ newPage: () => Promise.resolve(page) }),
        close: vi.fn().mockResolvedValue(undefined),
      }),
    },
  };
});

// Mock the SSH executor: the runCommand branch only needs a captured value, not a real host.
vi.mock('../src/execute/sshExec.js', () => ({
  runSshCommand: vi.fn(async () => ({
    exitCode: 0,
    stdout: 'ORD-77',
    stderr: '',
    saved: { varName: 'orderNo', value: 'ORD-77' },
  })),
  probeSsh: vi.fn(async () => 0),
  runObserveLog: vi.fn(),
}));

import { executeCaseReal } from '../src/execute/cdp.js';
import { createPlanVarScope, mergeProducedVars } from '../src/execute/planVars.js';

/** A tiny local HTTP server for the httpRequest saveAs capture. */
let server: Server;
let baseUrl: string;

beforeAll(async () => {
  server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'ORD-55' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  baseUrl = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const CASE_ID = '00000000-0000-4000-8000-00000000v001'.replace('v', '0');

describe('cdp · step capture records', () => {
  it('an extract step records the captured value on its own step result', async () => {
    const results = await executeCaseReal(
      CASE_ID,
      [{ order: 1, compiled: [{ kind: 'extract', locator: [{ strategy: 'css', value: '#no' }], varName: 'orderNo' }] }],
      { reportId: 'r-extract' },
    );
    expect(results[0]!.status).toBe('passed');
    expect(results[0]!.capturedVars).toEqual({ orderNo: 'ORD-2048' });
  });

  it('an httpRequest saveAs records the captured value', async () => {
    const results = await executeCaseReal(
      CASE_ID,
      [{
        order: 1,
        compiled: [{
          kind: 'httpRequest',
          method: 'GET',
          url: `${baseUrl}/order`,
          headers: [],
          saveAs: { varName: 'orderId', from: 'body', path: 'id' },
        }],
      }],
      { reportId: 'r-http' },
    );
    expect(results[0]!.status).toBe('passed');
    expect(results[0]!.capturedVars).toEqual({ orderId: 'ORD-55' });
  });

  it('a runCommand saveAs records the captured value', async () => {
    const envCtx = {
      resolveSsh: () => ({ label: 'host', host: '127.0.0.1', port: 22, user: 'u', password: 'p' }),
      sshHosts: [],
    } as unknown as EnvCtx;
    const results = await executeCaseReal(
      CASE_ID,
      [{
        order: 1,
        compiled: [{
          kind: 'runCommand',
          command: 'cat /tmp/order',
          saveAs: { varName: 'orderNo', from: 'stdout' },
        }],
      }],
      { reportId: 'r-cmd', envCtx },
    );
    expect(results[0]!.status).toBe('passed');
    expect(results[0]!.capturedVars).toEqual({ orderNo: 'ORD-77' });
  });

  it('a step that captures nothing records nothing', async () => {
    const results = await executeCaseReal(
      CASE_ID,
      [{ order: 1, compiled: [{ kind: 'navigate', url: 'https://example.com' }] }],
      { reportId: 'r-none' },
    );
    expect(results[0]!.capturedVars).toBeUndefined();
  });
});

describe('cdp · missing-variable message inside a plan run', () => {
  it('with a plan scope the message gains the "not produced" note and the produced names', async () => {
    const scope = createPlanVarScope();
    mergeProducedVars(scope, { userName: 'u', token: 't' }, 'login');
    const results = await executeCaseReal(
      CASE_ID,
      [{ order: 1, compiled: [{ kind: 'fill', locator: [{ strategy: 'css', value: '#f' }], value: '{{orderNo}}' }] }],
      { reportId: 'r-missing', planScope: scope },
    );
    expect(results[0]!.status).toBe('failed');
    expect(results[0]!.error).toContain('var-missing: {{orderNo}}');
    expect(results[0]!.error).toContain('计划变量未产出');
    expect(results[0]!.error).toContain('userName, token');
  });

  it('without a plan scope the message is unchanged', async () => {
    const results = await executeCaseReal(
      CASE_ID,
      [{ order: 1, compiled: [{ kind: 'fill', locator: [{ strategy: 'css', value: '#f' }], value: '{{orderNo}}' }] }],
      { reportId: 'r-missing-plain' },
    );
    expect(results[0]!.status).toBe('failed');
    expect(results[0]!.error).toContain('var-missing: {{orderNo}}');
    expect(results[0]!.error).not.toContain('计划变量未产出');
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd /Users/lyq/workdir/codedev/iTest/apps/api && npx vitest run test/execute-cdp-vars.test.ts`
Expected: FAIL — `capturedVars` is `undefined` in the extract case and the missing-variable message has no note (the `planScope` field does not exist on `ExecContext` yet → a TypeScript error, but vitest transpiles without type-checking, so the runtime failure is the assertion).

- [ ] **Step 3: Wire the capture sink into `cdp.ts`**

**(3a) Import the new module.** At the top of `apps/api/src/execute/cdp.ts`, next to the other local imports, add:

```ts
import { missingVarHint, type PlanVarScope } from './planVars.js';
```

**(3b) `ExecStepResult` — add the captured values.** After the `console?: ConsoleLogEntry[];` line (currently line 105), add:

```ts
  /** Runtime values this step captured (extract / httpRequest.saveAs / runCommand.saveAs). The plan-level variable channel reads them to hand the facts to later cases. */
  capturedVars?: Record<string, string>;
```

**(3c) `ExecContext` — add the plan scope.** After the `shouldAbort?: () => boolean | Promise<boolean>;` line (currently line 145), add:

```ts
  /** Plan-level variable table (one table per plan run). Present only inside a plan run; it lets a var-missing failure say "the plan variable was never produced" instead of guessing. */
  planScope?: PlanVarScope;
```

**(3d) `DispatchOpts` — add the capture sink.** After the `syslogSink?: { current: SyslogStepResult | null };` line (currently line 174), add:

```ts
  /** Records the runtime values this step captured (written by the extract / httpRequest / runCommand branches) */
  captureSink?: { current: Record<string, string> };
```

**(3e) The extract branch captures into the sink.** In `case 'extract':` (around line 730), replace:

```ts
      vars[action.varName] = resolved;
      return;
```

with:

```ts
      vars[action.varName] = resolved;
      // The plan-level variable channel reads the captured value from the step result.
      if (opts.captureSink) opts.captureSink.current[action.varName] = resolved;
      return;
```

**(3f) The runCommand branch captures into the sink.** In `case 'runCommand':` (around line 854), replace:

```ts
      if (result.saved) opts.vars[result.saved.varName] = result.saved.value;
      return;
```

with:

```ts
      if (result.saved) {
        opts.vars[result.saved.varName] = result.saved.value;
        if (opts.captureSink) opts.captureSink.current[result.saved.varName] = result.saved.value;
      }
      return;
```

**(3g) The httpRequest branch captures into the sink.** In `case 'httpRequest':` (around line 890), replace:

```ts
      if (result.saved) opts.vars[result.saved.varName] = result.saved.value;
```

with:

```ts
      if (result.saved) {
        opts.vars[result.saved.varName] = result.saved.value;
        if (opts.captureSink) opts.captureSink.current[result.saved.varName] = result.saved.value;
      }
```

**(3h) Reset the sink per step.** In the step loop, after `opts.cacheSink = { current: false };` (around line 1380), add:

```ts
    opts.captureSink = { current: {} };
```

**(3i) Put the captured values on the three result shapes.** In `passedResult` (around line 1480), `aiPassed` (around line 1606) and `failedResult` (around line 1635), add the same spread right after the `syslog: opts.syslogSink.current ?? undefined,` line of each:

```ts
        ...(opts.captureSink && Object.keys(opts.captureSink.current).length
          ? { capturedVars: { ...opts.captureSink.current } }
          : {}),
```

**(3j) Enrich the `var-missing` message.** In the step loop's `catch` block, right after `const classified = classify(e, { action: failedAction, durationMs });` (around line 1522), add:

```ts
      // Plan-level variable channel: a var-missing failure inside a plan run also says whether the plan produced the variable at all.
      // Placed after classify() on purpose — the added text must not influence the failure classification.
      if (ctx.planScope) {
        const hinted = missingVarHint(ctx.planScope, rawMsg);
        if (hinted !== rawMsg) {
          rawMsg = hinted;
          if (e instanceof Error) e.message = rawMsg;
        }
      }
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `cd /Users/lyq/workdir/codedev/iTest/apps/api && npx vitest run test/execute-cdp-vars.test.ts`
Expected: `Test Files  1 passed` / `Tests  6 passed`.

- [ ] **Step 5: Run the existing cdp test file to prove nothing regressed**

Run: `cd /Users/lyq/workdir/codedev/iTest/apps/api && npx vitest run test/execute-cdp.test.ts`
Expected: `Test Files  1 passed` / `Tests  N passed` (all pre-existing cases still green).

- [ ] **Step 6: Typecheck**

Run: `cd /Users/lyq/workdir/codedev/iTest/apps/api && pnpm typecheck`
Expected: no errors.

- [ ] **Step 7: Commit**

```bash
cd /Users/lyq/workdir/codedev/iTest
git add apps/api/src/execute/cdp.ts apps/api/test/execute-cdp-vars.test.ts
git commit -m "feat(api): record step-captured values and explain an unproduced plan variable"
```

---

### Task 3: `runCase` / engines — read the plan table, hand back what the case captured

**Files:**
- Modify: `apps/api/src/execute/engine.ts` (`EngineInput`, line ~46)
- Modify: `apps/api/src/execute/webEngine.ts` (`ExecContext` literal, line ~35)
- Modify: `apps/api/src/execute/desktopEngine.ts` (`ExecContext` literal, line ~94)
- Modify: `apps/api/src/execute/runCase.ts` (imports; `runCase` opts ~line 100; dataset loop ~line 115; `runCaseOnce` opts ~line 143 and its catch return ~line 213; `runCaseOnceInner` opts ~line 231, forceFail return ~line 242, `initialVars` ~line 398, `execCtx` ~line 399, three `engineInput` literals ~lines 421/471/536, final return ~line 615)
- Test: `apps/api/test/run-case-plan-vars.test.ts` (new)

- [ ] **Step 1: Write the failing test**

Create `apps/api/test/run-case-plan-vars.test.ts`:

```ts
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import { Pool } from 'pg';
import { createTestDatabase } from './helpers/pg.js';
import { SCHEMA_SQL, seedOrg, seedProject } from './helpers/db.js';

/**
 * runCase reads the plan-level variable table as initial variables and hands back the values the case captured.
 * The browser machinery is mocked (no chromium): the mocked executor returns a step result carrying capturedVars.
 */
const { execMock } = vi.hoisted(() => ({ execMock: vi.fn() }));
vi.mock('../src/execute/cdp.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, executeCaseReal: execMock, executeCaseInBrowser: execMock };
});

let pool: Pool;
let app: import('express').Express;

beforeAll(async () => {
  const pgDb = await createTestDatabase();
  process.env.DATABASE_URL = pgDb.uri;
  process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY ?? 'nqh12UCAW+ZhepC+gqL/n1phEn5mo+xq82Key67ePXI=';
  pool = new Pool({ connectionString: pgDb.uri });
  await pool.query(SCHEMA_SQL);
  const { default: express } = await import('express');
  const { casesRoute } = await import('../src/routes/cases.js');
  const { datasetsRoute } = await import('../src/routes/datasets.js');
  const { errorHandler } = await import('../src/middleware/errorHandler.js');
  app = express();
  app.use(express.json());
  const { userId, username, orgId, orgPath } = await seedOrg(pool);
  const { managerUserOf } = await import('./helpers/auth.js');
  app.use('/api', (req, _res, next) => {
    req.user = managerUserOf(userId, username, orgId, orgPath);
    next();
  });
  app.use('/api', datasetsRoute);
  app.use('/api/cases', casesRoute);
  app.use(errorHandler);
}, 60_000);

afterAll(async () => {
  const { pool: dbPool } = await import('../src/db/client.js');
  await dbPool.end();
  await pool.end();
});

/** The default web environment (no embedded credentials): the mechanical execution is mocked into empty steps. */
async function seedDefaultEnv(projectId: string): Promise<void> {
  await pool.query(`INSERT INTO test_environments(project_id, name, is_default) VALUES ($1, '默认', true)`, [projectId]);
}

describe('runCase · the plan-level variable table', () => {
  it('the plan table reaches the case as initial variables, and the captured values come back', async () => {
    const { projectId, groupId, versionId } = await seedProject(pool);
    await seedDefaultEnv(projectId);
    const created = await request(app).post('/api/cases').send({ title: '查订单', groupId, versionId });
    const caseId = created.body.id as string;

    execMock.mockReset();
    execMock.mockResolvedValue([
      { order: 1, status: 'passed', durationMs: 1, capturedVars: { orderNo: '8823' } },
    ]);

    const { runCase } = await import('../src/execute/runCase.js');
    const { createPlanVarScope, mergeProducedVars } = await import('../src/execute/planVars.js');
    const scope = createPlanVarScope();
    mergeProducedVars(scope, { token: 'abc' }, '登录用例');

    const r = await runCase(caseId, { planScope: scope });

    expect(r.status).toBe('passed');
    // The mocked executor receives the ExecContext as its third argument.
    const ctx = execMock.mock.calls[0]![2] as { initialVars?: Record<string, string> };
    expect(ctx.initialVars).toEqual({ token: 'abc' });
    // The values the case captured come back to the caller (the plan runner merges them into the table).
    expect(r.producedVars).toEqual({ orderNo: '8823' });
  });

  it('a single-case run without a plan scope keeps the old initial variables', async () => {
    const { projectId, groupId, versionId } = await seedProject(pool);
    await seedDefaultEnv(projectId);
    const created = await request(app).post('/api/cases').send({ title: '查订单 2', groupId, versionId });
    const caseId = created.body.id as string;

    execMock.mockReset();
    execMock.mockResolvedValue([]);

    const { runCase } = await import('../src/execute/runCase.js');
    const r = await runCase(caseId);

    expect(r.status).toBe('passed');
    const ctx = execMock.mock.calls[0]![2] as { initialVars?: Record<string, string> };
    expect(ctx.initialVars).toBeUndefined();
    expect(r.producedVars).toEqual({});
  });

  it('a dataset case: the plan variable reaches every row, the dataset column wins, and the last row wins for the produced values', async () => {
    const { projectId, groupId, versionId } = await seedProject(pool);
    await seedDefaultEnv(projectId);
    const ds = await request(app).post(`/api/projects/${projectId}/datasets`).send({
      name: '订单数据',
      columns: [{ name: 'userName', sensitive: false }],
      rows: [
        { disabled: false, cells: { userName: 'alice' } },
        { disabled: false, cells: { userName: 'bob' } },
      ],
    });
    expect(ds.status).toBe(200);
    const created = await request(app).post('/api/cases').send({ title: '下单', groupId, versionId });
    const caseId = created.body.id as string;
    await pool.query(`UPDATE test_cases SET dataset_id = $1 WHERE id = $2`, [ds.body.id, caseId]);

    execMock.mockReset();
    // One captured value per row: the row order decides which one survives (known limitation: no row-level pairing).
    execMock
      .mockResolvedValueOnce([{ order: 1, status: 'passed', durationMs: 1, capturedVars: { orderNo: 'A' } }])
      .mockResolvedValueOnce([{ order: 1, status: 'passed', durationMs: 1, capturedVars: { orderNo: 'B' } }]);

    const { runCase } = await import('../src/execute/runCase.js');
    const { createPlanVarScope, mergeProducedVars } = await import('../src/execute/planVars.js');
    const scope = createPlanVarScope();
    mergeProducedVars(scope, { token: 'abc' }, '登录用例');

    const r = await runCase(caseId, { planScope: scope });

    expect(r.status).toBe('passed');
    // The dataset column beats the plan variable of the same name; a plan variable of another name is still delivered.
    const firstCtx = execMock.mock.calls[0]![2] as { initialVars?: Record<string, string> };
    expect(firstCtx.initialVars).toEqual({ token: 'abc', userName: 'alice' });
    const secondCtx = execMock.mock.calls[1]![2] as { initialVars?: Record<string, string> };
    expect(secondCtx.initialVars).toEqual({ token: 'abc', userName: 'bob' });
    // The captured values of the two rows: the last row wins.
    expect(r.producedVars).toEqual({ orderNo: 'B' });
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd /Users/lyq/workdir/codedev/iTest/apps/api && npx vitest run test/run-case-plan-vars.test.ts`
Expected: FAIL — `ctx.initialVars` is `undefined` (the plan table is not merged yet) and `r.producedVars` is `undefined`.

- [ ] **Step 3: Add `planScope` to `EngineInput`**

In `apps/api/src/execute/engine.ts`, after the `shouldAbort?: () => boolean | Promise<boolean>;` line in `EngineInput` (around line 46), add:

```ts
  /** Plan-level variable table (one table per plan run): the values captured by earlier cases in the same run are read as initial variables. Absent in single-case execution. */
  planScope?: import('./planVars.js').PlanVarScope;
```

- [ ] **Step 4: Put `planScope` into the `ExecContext` of both browser engines**

In `apps/api/src/execute/webEngine.ts`, after the `...(input.shouldAbort ? { shouldAbort: input.shouldAbort } : {}),` line of the `ExecContext` literal (around line 35), add:

```ts
      ...(input.planScope ? { planScope: input.planScope } : {}),
```

In `apps/api/src/execute/desktopEngine.ts`, after the same line of its `ExecContext` literal (around line 94), add:

```ts
        ...(input.planScope ? { planScope: input.planScope } : {}),
```

(`mobileEngine.ts` needs no change — it builds its variable map straight from `input.initialVars`, so it consumes plan variables automatically.)

- [ ] **Step 5: `runCase.ts` — accept the plan scope and hand back the captured values**

**(5a) Import.** At the top of `apps/api/src/execute/runCase.ts`, add:

```ts
import { mergeInitialVars, collectProducedVars, type PlanVarScope } from './planVars.js';
```

**(5b) `runCase` options.** Inside the `opts?: { ... }` type of `runCase` (around line 100), add:

```ts
    /** Plan-level variable table (one table per plan run): the values captured by earlier cases are read as initial variables; absent in single-case execution. */
    planScope?: PlanVarScope;
```

**(5c) `runCase` return type + dataset loop.** Change the signature's return type (around line 102) to:

```ts
): Promise<{ reportId: string; status: string; reportIds?: string[]; producedVars?: Record<string, string> }> {
```

and change the dataset branch (around lines 113-121) to:

```ts
    const reportIds: string[] = [];
    let finalStatus = 'passed';
    // The values captured by the rows are merged into one map (a later row overwrites an earlier one with the same name).
    const producedVars: Record<string, string> = {};
    for (const row of plan.rows) {
      // Row failure doesn't interrupt: any single-row error was already recorded as that row's failed report inside runCaseOnce; this only aggregates.
      const r = await runCaseOnce(caseId, caseRow, { ...opts, datasetBatchId: batchId }, row);
      reportIds.push(r.reportId);
      if (r.status !== 'passed') finalStatus = 'failed';
      Object.assign(producedVars, r.producedVars ?? {});
    }
    return { reportId: reportIds[0]!, status: finalStatus, reportIds, producedVars };
```

**(5d) `runCaseOnce` options and return type.** Inside the `opts: { ... } | undefined` type of `runCaseOnce` (around line 143), add:

```ts
    planScope?: PlanVarScope;
```

and change its return type (around line 146) to:

```ts
): Promise<{ reportId: string; status: string; producedVars: Record<string, string> }> {
```

In its catch block, change the final `return { reportId, status: 'failed' };` (around line 213) to:

```ts
    return { reportId, status: 'failed', producedVars: {} };
```

**(5e) `runCaseOnceInner` options and return type.** Inside the `opts: { ... } | undefined` type of `runCaseOnceInner` (around line 231), add:

```ts
    planScope?: PlanVarScope;
```

and change its return type (around line 237) to:

```ts
): Promise<{ reportId: string; status: string; producedVars: Record<string, string> }> {
```

In the force-fail early return (around line 242), change `return { reportId, status: 'failed' };` to:

```ts
    return { reportId, status: 'failed', producedVars: {} };
```

**(5f) Merge the plan table into the initial variables.** Replace the `initialVars` line (around line 398):

```ts
    const initialVars = rowPlan ? { ...rowPlan.vars, ...webVars } : (Object.keys(webVars).length ? webVars : undefined);
```

with:

```ts
    // Variable sources (highest precedence first): system variables web_<name> > dataset row columns > plan variables.
    // The plan variables are the values captured by the earlier cases of the same plan run.
    const initialVars = mergeInitialVars({
      ...(opts?.planScope ? { planVars: opts.planScope.values } : {}),
      ...(rowPlan ? { rowVars: rowPlan.vars } : {}),
      ...(Object.keys(webVars).length ? { webVars } : {}),
    });
```

**(5g) Pass the scope into the context and the engines.** In the `execCtx` literal (around line 399), after the `...(opts?.shouldAbort ? { shouldAbort: opts.shouldAbort } : {}),` line, add:

```ts
      ...(opts?.planScope ? { planScope: opts.planScope } : {}),
```

In each of the three `engineInput` literals (mobile ~line 421, desktop ~line 471, web ~line 536), after the same `shouldAbort` line, add:

```ts
        ...(opts?.planScope ? { planScope: opts.planScope } : {}),
```

**(5h) Hand back the captured values.** Right before the final `return { reportId, status };` of `runCaseOnceInner` (around line 615), replace it with:

```ts
  // The values this case captured (extract / httpRequest.saveAs / runCommand.saveAs): the plan runner merges them into the plan variable table.
  const producedVars = collectProducedVars(stepResults);
  return { reportId, status, producedVars };
```

- [ ] **Step 6: Run the test to verify it passes**

Run: `cd /Users/lyq/workdir/codedev/iTest/apps/api && npx vitest run test/run-case-plan-vars.test.ts`
Expected: `Test Files  1 passed` / `Tests  3 passed`.

- [ ] **Step 7: Typecheck + regression run**

Run: `cd /Users/lyq/workdir/codedev/iTest/apps/api && pnpm typecheck`
Expected: no errors.

Run: `cd /Users/lyq/workdir/codedev/iTest/apps/api && npx vitest run test/plan-run-groups.test.ts test/execute-cdp.test.ts`
Expected: both files green (`Test Files  2 passed`).

- [ ] **Step 8: Commit**

```bash
cd /Users/lyq/workdir/codedev/iTest
git add apps/api/src/execute/engine.ts apps/api/src/execute/webEngine.ts apps/api/src/execute/desktopEngine.ts apps/api/src/execute/runCase.ts apps/api/test/run-case-plan-vars.test.ts
git commit -m "feat(api): cases read the plan variable table and report the values they captured"
```

---

### Task 4: `runPlan.ts` — the table lives for one plan run

**Files:**
- Modify: `apps/api/src/execute/runPlan.ts` (import; `pcs` select ~line 165; login-prepare `runCase` ~line 321 + merge ~line 349; business-case `runCase` ~line 443 + merge ~line 475)
- Test: `apps/api/test/plan-run-vars.test.ts` (new)

- [ ] **Step 1: Write the failing test**

Create `apps/api/test/plan-run-vars.test.ts`:

```ts
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import { Pool } from 'pg';
import { createTestDatabase } from './helpers/pg.js';
import { SCHEMA_SQL, seedOrg, seedProject } from './helpers/db.js';

/**
 * The plan-level variable channel end to end: a case of one group captures a runtime fact, a case of the next
 * group reads it as an initial variable — across execution ends too (a desktop case captures, a web case consumes).
 */
const { execMock } = vi.hoisted(() => ({ execMock: vi.fn() }));
vi.mock('../src/execute/cdp.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, executeCaseReal: execMock, executeCaseInBrowser: execMock };
});

// The desktop engine connects to a real execution node over CDP; the test replaces it with a stub that
// produces a captured value (the desktop path is the one the plan-level channel is designed for).
vi.mock('../src/execute/desktopEngine.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    DesktopEngine: class {
      readonly platform = 'desktop';
      async prepare(): Promise<void> {}
      async release(): Promise<void> {}
      async execute(_input: unknown, _targetUrl?: string, _preflight?: unknown, onStep?: (r: unknown) => void) {
        const result = { order: 1, status: 'passed', durationMs: 1, capturedVars: { orderNo: '8823' } };
        onStep?.(result);
        return [result];
      }
    },
  };
});

let pool: Pool;
let app: import('express').Express;

beforeAll(async () => {
  const pgDb = await createTestDatabase();
  process.env.DATABASE_URL = pgDb.uri;
  process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY ?? 'nqh12UCAW+ZhepC+gqL/n1phEn5mo+xq82Key67ePXI=';
  pool = new Pool({ connectionString: pgDb.uri });
  await pool.query(SCHEMA_SQL);
  const { default: express } = await import('express');
  const { plansRoute } = await import('../src/routes/plans.js');
  const { planRunsRoute } = await import('../src/routes/planRuns.js');
  const { casesRoute } = await import('../src/routes/cases.js');
  const { errorHandler } = await import('../src/middleware/errorHandler.js');
  app = express();
  app.use(express.json());
  const { userId, username, orgId, orgPath } = await seedOrg(pool);
  const { managerUserOf } = await import('./helpers/auth.js');
  app.use('/api', (req, _res, next) => {
    req.user = managerUserOf(userId, username, orgId, orgPath);
    next();
  });
  app.use('/api/projects/:projectId/plans', plansRoute);
  app.use('/api/plans', plansRoute);
  app.use('/api/plan-runs', planRunsRoute);
  app.use('/api/cases', casesRoute);
  app.use(errorHandler);
}, 60_000);

afterAll(async () => {
  const { pool: dbPool } = await import('../src/db/client.js');
  await dbPool.end();
  await pool.end();
});

async function seedDefaultEnv(projectId: string): Promise<void> {
  await pool.query(`INSERT INTO test_environments(project_id, name, is_default) VALUES ($1, '默认', true)`, [projectId]);
}

interface RunDetail {
  status: string;
  passedCases: number;
  failedCases: number;
}

async function waitRun(runId: string): Promise<RunDetail> {
  let detail: { body: RunDetail } | undefined;
  for (let i = 0; i < 100; i++) {
    detail = await request(app).get(`/api/plan-runs/${runId}`);
    if (detail.body.status !== 'running') return detail.body;
    await new Promise((r) => setTimeout(r, 100));
  }
  return detail!.body;
}

describe('plan run · the cross-case variable channel', () => {
  it('a desktop case captures a fact, a web case in the next group reads it', async () => {
    const { projectId, groupId, versionId } = await seedProject(pool);
    await seedDefaultEnv(projectId);
    const plan = await request(app).post(`/api/projects/${projectId}/plans`).send({ name: 'P', versionId });
    const planId = plan.body.id as string;
    const gA = await request(app).post(`/api/plans/${planId}/groups`).send({ name: '桌面端' });
    const gB = await request(app).post(`/api/plans/${planId}/groups`).send({ name: 'Web' });

    const producer = await request(app).post('/api/cases').send({ title: '桌面端下单', groupId, versionId });
    const producerId = producer.body.id as string;
    await pool.query(`UPDATE test_cases SET platform='desktop' WHERE id=$1`, [producerId]);
    const consumer = await request(app).post('/api/cases').send({ title: 'Web 端查订单', groupId, versionId });

    await request(app).put(`/api/plans/${planId}/groups/${gA.body.id}/cases`).send({ caseIds: [producerId] });
    await request(app).put(`/api/plans/${planId}/groups/${gB.body.id}/cases`).send({ caseIds: [consumer.body.id] });

    execMock.mockReset();
    execMock.mockResolvedValue([]);

    const r = await request(app).post(`/api/plans/${planId}/run`);
    expect(r.status).toBe(200);
    const detail = await waitRun(r.body.runId as string);
    expect(detail.status).toBe('passed');
    expect(detail.passedCases).toBe(2);

    // The web case received the value the desktop case captured.
    const ctx = execMock.mock.calls[0]![2] as { initialVars?: Record<string, string> };
    expect(ctx.initialVars).toEqual({ orderNo: '8823' });
  });

  it('a failing producing case exports nothing', async () => {
    const { projectId, groupId, versionId } = await seedProject(pool);
    await seedDefaultEnv(projectId);
    const plan = await request(app).post(`/api/projects/${projectId}/plans`).send({ name: 'P2', versionId });
    const planId = plan.body.id as string;
    const gA = await request(app).post(`/api/plans/${planId}/groups`).send({ name: 'A' });
    const gB = await request(app).post(`/api/plans/${planId}/groups`).send({ name: 'B' });

    const producer = await request(app).post('/api/cases').send({ title: '失败的生产者', groupId, versionId });
    const consumer = await request(app).post('/api/cases').send({ title: '消费者', groupId, versionId });
    await request(app).put(`/api/plans/${planId}/groups/${gA.body.id}/cases`).send({ caseIds: [producer.body.id] });
    await request(app).put(`/api/plans/${planId}/groups/${gB.body.id}/cases`).send({ caseIds: [consumer.body.id] });

    execMock.mockReset();
    // The first (producing) case fails; the second one passes.
    execMock
      .mockResolvedValueOnce([{ order: 1, status: 'failed', durationMs: 1, error: 'boom' }])
      .mockResolvedValueOnce([]);

    const r = await request(app).post(`/api/plans/${planId}/run`);
    const detail = await waitRun(r.body.runId as string);
    expect(detail.failedCases).toBe(1);

    // The consumer got no plan variables.
    const ctx = execMock.mock.calls[1]![2] as { initialVars?: Record<string, string> };
    expect(ctx.initialVars).toBeUndefined();
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd /Users/lyq/workdir/codedev/iTest/apps/api && npx vitest run test/plan-run-vars.test.ts`
Expected: FAIL — the consumer's `initialVars` is `undefined` (the plan runner does not own a table yet).

- [ ] **Step 3: Own the table in `runPlan.ts`**

**(3a) Import.** At the top of `apps/api/src/execute/runPlan.ts`, add:

```ts
import { createPlanVarScope, mergeProducedVars, type PlanVarLog } from './planVars.js';
```

**(3b) Read the case title.** In the `pcs` select (around line 165), add the title so a produced variable can name its source:

```ts
      title: testCases.title,
```

**(3c) Create the table + the log helper.** In `runPlanAsync`, right after the `const pcs = await db.select({...})` block ends (around line 179) and before `const groupOfId = ...`, add:

```ts
  // The plan-level variable table: one table per plan run, shared across groups and execution ends.
  const planScope = createPlanVarScope();
  // Overwrites and reserved-prefix skips go to the server log (never into the report).
  const logPlanVar: PlanVarLog = (level, meta, msg) => {
    if (level === 'warn') logger.warn({ planRunId, ...meta }, msg);
    else logger.info({ planRunId, ...meta }, msg);
  };
```

**(3d) The login-prepare case participates.** In the `loginCaseRunner` (around line 321), add `planScope` to the `runCase` options:

```ts
                      planScope,
```

and right after the `if (r.status !== 'passed') { ... }` block (around line 349), add:

```ts
                    if (r.status === 'passed') {
                      mergeProducedVars(planScope, r.producedVars ?? {}, '登录准备用例', logPlanVar);
                    }
```

**(3e) The business cases participate.** In the business-case `runCase` call (around line 443), add `planScope` to the options:

```ts
                planScope,
```

and right after `if (r.status === 'passed') passed += 1;` (around line 475), add:

```ts
              if (r.status === 'passed') {
                mergeProducedVars(planScope, r.producedVars ?? {}, c.title, logPlanVar);
              }
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `cd /Users/lyq/workdir/codedev/iTest/apps/api && npx vitest run test/plan-run-vars.test.ts`
Expected: `Test Files  1 passed` / `Tests  2 passed`.

- [ ] **Step 5: Regression run + typecheck**

Run: `cd /Users/lyq/workdir/codedev/iTest/apps/api && npx vitest run test/plan-run-groups.test.ts test/run-case-plan-vars.test.ts test/plan-vars.test.ts test/execute-cdp-vars.test.ts`
Expected: `Test Files  4 passed`.

Run: `cd /Users/lyq/workdir/codedev/iTest/apps/api && pnpm typecheck`
Expected: no errors.

- [ ] **Step 6: Commit**

```bash
cd /Users/lyq/workdir/codedev/iTest
git add apps/api/src/execute/runPlan.ts apps/api/test/plan-run-vars.test.ts
git commit -m "feat(api): plan runs share one variable table across groups and execution ends"
```

---

### Task 5: The report shows what a step captured

**Files:**
- Modify: `apps/web/src/components/report/ReportStepTimeline.tsx` (`StepResult` ~line 62; the result cells ~line 288)
- Modify: `apps/web/src/i18n/locales/zh-CN/reports.json` (new `capturedVars` key after the `stepNote` block)
- Modify: `apps/web/src/i18n/locales/en-US/reports.json` (same)
- Test: `apps/web/src/components/report/ReportStepTimeline.capturedVars.test.tsx` (new)

- [ ] **Step 1: Write the failing test**

Create `apps/web/src/components/report/ReportStepTimeline.capturedVars.test.tsx`:

```tsx
import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import ReportStepTimeline, { type StepResult } from './ReportStepTimeline';
import '../../i18n';

/**
 * The report must show the runtime values a step captured — that is where a reader finds out what the
 * plan-level variable channel actually handed to the later cases.
 */
const capturedStep: StepResult = {
  order: 2,
  status: 'passed',
  durationMs: 8,
  capturedVars: { orderNo: '8823' },
};

describe('ReportStepTimeline · 捕获变量', () => {
  it('有 capturedVars 时渲染捕获变量块与变量值', () => {
    render(<ReportStepTimeline stepResults={[capturedStep]} isRunning={false} />);
    expect(screen.getByText('捕获变量')).toBeTruthy();
    expect(screen.getByText(/orderNo = 8823/)).toBeTruthy();
  });

  it('老报告无 capturedVars → 不渲染该块', () => {
    const legacy: StepResult = { order: 1, status: 'passed', durationMs: 5 };
    render(<ReportStepTimeline stepResults={[legacy]} isRunning={false} />);
    expect(screen.queryByText('捕获变量')).toBeNull();
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd /Users/lyq/workdir/codedev/iTest/apps/web && npx vitest run src/components/report/ReportStepTimeline.capturedVars.test.tsx`
Expected: FAIL — 「捕获变量」 is not rendered (and `capturedVars` is not on `StepResult` yet).

- [ ] **Step 3: Extend `StepResult`**

In `apps/web/src/components/report/ReportStepTimeline.tsx`, after the `aiUsage?: AiUsage;` line of the `StepResult` interface (around line 62), add:

```ts
  /** The runtime values this step captured (extract / httpRequest.saveAs / runCommand.saveAs); absent on legacy reports */
  capturedVars?: Record<string, string>;
```

- [ ] **Step 4: Render the captured variables**

In the same file, after the `{s.command && <CommandResultCell command={s.command} />}` line (around line 288), add:

```tsx
          {s.capturedVars && Object.keys(s.capturedVars).length > 0 && (
            <div
              className="flex gap-2 items-start text-[11px] px-2 py-1 rounded-[4px]"
              style={{ background: 'var(--muted)', color: 'var(--muted-foreground)' }}
            >
              <span className="shrink-0 font-medium">{t('reports:capturedVars.label')}</span>
              <span className="min-w-0 break-words font-mono">
                {Object.entries(s.capturedVars).map(([k, v]) => `${k} = ${v}`).join(', ')}
              </span>
            </div>
          )}
```

- [ ] **Step 5: Add the i18n keys**

In `apps/web/src/i18n/locales/zh-CN/reports.json`, right after the closing `}` of the `"stepNote"` block (around line 99), add:

```json
  "capturedVars": {
    "label": "捕获变量"
  },
```

In `apps/web/src/i18n/locales/en-US/reports.json`, right after the closing `}` of the `"stepNote"` block (around line 101), add:

```json
  "capturedVars": {
    "label": "Captured variables"
  },
```

- [ ] **Step 6: Run the test to verify it passes**

Run: `cd /Users/lyq/workdir/codedev/iTest/apps/web && npx vitest run src/components/report/ReportStepTimeline.capturedVars.test.tsx`
Expected: `Test Files  1 passed` / `Tests  2 passed`.

- [ ] **Step 7: Web verify (typecheck + i18n + tests)**

Run: `cd /Users/lyq/workdir/codedev/iTest/apps/web && pnpm verify`
Expected: typecheck passes, `i18n:check` reports no missing keys, all web tests pass.

- [ ] **Step 8: Commit**

```bash
cd /Users/lyq/workdir/codedev/iTest
git add apps/web/src/components/report/ReportStepTimeline.tsx apps/web/src/components/report/ReportStepTimeline.capturedVars.test.tsx apps/web/src/i18n/locales/zh-CN/reports.json apps/web/src/i18n/locales/en-US/reports.json
git commit -m "feat(web): the report shows the runtime values a step captured"
```

---

### Task 6: The authoring side — tell the AI (and the user) where a variable may come from

**Files:**
- Modify: `apps/api/src/agent/prompts/step-dsl-spec.ts` (the `sql` action's variable-source sentence ~line 29; the rule list ~line 66)
- Modify: `apps/api/src/pi/space/tools/stage-tools.ts` (`STAGE_PROMPT_GUIDELINES`, the `{{变量名}}` rule ~line 476)
- Modify: `apps/api/src/pi/space/tools/case-ops-tools.ts` (`STAGE_CASE_OP_GUIDELINES`, the dataset-column line ~line 124)
- Modify: `apps/web/src/i18n/locales/zh-CN/cases.json` (`varUndefined`, ~line 128)
- Modify: `apps/web/src/i18n/locales/en-US/cases.json` (`varUndefined`, ~line 134)
- Modify: `apps/web/src/i18n/locales/zh-CN/reports.json` (`stepNote.varUndefined`, ~line 90)
- Modify: `apps/web/src/i18n/locales/en-US/reports.json` (`stepNote.varUndefined`, ~line 92)
- Test: `apps/api/test/plan-var-prompts.test.ts` (new)

- [ ] **Step 1: Write the failing test**

Create `apps/api/test/plan-var-prompts.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { STEP_DSL_SPEC } from '../src/agent/prompts/step-dsl-spec.js';
import { STAGE_PROMPT_GUIDELINES } from '../src/pi/space/tools/stage-tools.js';
import { STAGE_CASE_OP_GUIDELINES } from '../src/pi/space/tools/case-ops-tools.js';

/**
 * The authoring AI must know that a variable may also come from an earlier case of the same execution plan —
 * otherwise it never writes {{orderNo}} for a value produced by another case, and never captures such a value.
 */
describe('authoring prompts · the plan-level variable source', () => {
  it('the DSL spec names the plan-level variable source', () => {
    expect(STEP_DSL_SPEC).toContain('同一执行计划');
    expect(STEP_DSL_SPEC).toContain('extract');
  });

  it('the staging guidelines do not require every {{variable}} to match a dataset column', () => {
    const text = STAGE_PROMPT_GUIDELINES.join('\n');
    expect(text).toContain('前序用例');
    expect(text).not.toContain('必须与数据集列名逐字一致');
  });

  it('the case-op guidelines name the plan-level variable source', () => {
    const text = STAGE_CASE_OP_GUIDELINES.join('\n');
    expect(text).toContain('前序用例');
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd /Users/lyq/workdir/codedev/iTest/apps/api && npx vitest run test/plan-var-prompts.test.ts`
Expected: FAIL — the prompts do not mention a plan-level variable source yet.

- [ ] **Step 3: The DSL spec**

In `apps/api/src/agent/prompts/step-dsl-spec.ts`:

**(3a)** In the `sql` action description (around line 29), replace the sentence:

```
变量值来自数据集列或前置 extract/saveAs 定义的变量。
```

with:

```
变量值来自数据集列、本用例前置 extract/saveAs 捕获的变量、或同一执行计划中前序用例捕获的变量。
```

**(3b)** After rule 8 in the rule list (around line 66), add:

```
9. **变量有三个来源**：数据集列（{{列名}}）、本用例前置 extract/saveAs 捕获的变量、同一执行计划中前序用例捕获的变量（跨用例传递运行时事实——前一个用例用 extract 捕获 orderNo，后一个用例就能填 {{orderNo}}）。变量名取业务含义名（如 orderNo / userId），不要用 answer / result1 这类无意义名；确定要被后续用例消费的值，必须用 extract（或 httpRequest/runCommand 的 saveAs）捕获。
```

- [ ] **Step 4: The staging guidelines**

In `apps/api/src/pi/space/tools/stage-tools.ts`, replace this line of `STAGE_PROMPT_GUIDELINES` (around line 476):

```
  '步骤里的 {{变量名}} 必须与数据集列名逐字一致（列名只能字母/下划线开头,中文列名非法）——stage_case 响应附「变量体检」,引用未定义/不一致变量时请立即修正后重发。',
```

with:

```
  '步骤里的 {{变量名}} 有三个来源：数据集列名（列名只能字母/下划线开头,中文列名非法）、本用例前置 extract/saveAs 捕获的变量、同一执行计划中前序用例捕获的变量（跨用例传递运行时事实）。用数据集列时列名必须逐字一致；确定要被后续用例消费的值必须用 extract（或 httpRequest/runCommand 的 saveAs）捕获,变量名取业务含义名（如 orderNo）。stage_case 响应附「变量体检」,引用未定义/不一致变量时请立即修正后重发。',
```

- [ ] **Step 5: The case-op guidelines**

In `apps/api/src/pi/space/tools/case-ops-tools.ts`, replace this line of `STAGE_CASE_OP_GUIDELINES` (around line 124):

```
  '用例绑定/解绑数据集走 update_case(patch.datasetId)（跨项目数据集会被拒绝）；数据集列名即回放初始变量 {{列名}}，insert_step/update_step 响应会附「变量体检」反馈，引用未定义变量时请修正 compiled 或先确认数据集列名（manage_datasets list / get）。',
```

with:

```
  '用例绑定/解绑数据集走 update_case(patch.datasetId)（跨项目数据集会被拒绝）；回放初始变量有三个来源：数据集列名 {{列名}}、本用例前置 extract/saveAs 捕获的变量、同一执行计划中前序用例捕获的变量（跨用例传递运行时事实）。insert_step/update_step 响应会附「变量体检」反馈，引用未定义变量时请修正 compiled 或先确认数据集列名（manage_datasets list / get）。',
```

- [ ] **Step 6: The variable-check wording (zh-CN)**

In `apps/web/src/i18n/locales/zh-CN/cases.json`, replace the `varUndefined` value (around line 128):

```json
  "varUndefined": "步骤 {{order}} 引用了未定义变量 {{name}}（{{field}}）",
```

with:

```json
  "varUndefined": "步骤 {{order}} 引用了未定义变量 {{name}}（{{field}}）：可能来自数据集列、本用例前置 extract/saveAs，或同一执行计划中前序用例的捕获",
```

- [ ] **Step 7: The variable-check wording (en-US)**

In `apps/web/src/i18n/locales/en-US/cases.json`, replace the `varUndefined` value (around line 134):

```json
  "varUndefined": "Step {{order}} references undefined variable {{name}} ({{field}})",
```

with:

```json
  "varUndefined": "Step {{order}} references undefined variable {{name}} ({{field}}): it may come from a dataset column, a preceding extract/saveAs in this case, or a capture from an earlier case in the same execution plan",
```

- [ ] **Step 8: The report-side variable note (zh-CN)**

In `apps/web/src/i18n/locales/zh-CN/reports.json`, replace the `stepNote.varUndefined` value (around line 90):

```json
    "varUndefined": "未定义：在该步骤之前添加 extract 步骤抽取该变量，或检查变量名拼写（用例页保存步骤时会显示变量体检提示）。",
```

with:

```json
    "varUndefined": "未定义：变量可能来自数据集列、本用例前置 extract/saveAs，或同一执行计划中前序用例的捕获；也请检查变量名拼写（用例页保存步骤时会显示变量体检提示）。",
```

- [ ] **Step 9: The report-side variable note (en-US)**

In `apps/web/src/i18n/locales/en-US/reports.json`, replace the `stepNote.varUndefined` value (around line 92):

```json
    "varUndefined": "Undefined: add an extract step before this step to capture the variable, or check the variable name spelling (the case page shows a variable check hint when saving steps).",
```

with:

```json
    "varUndefined": "Undefined: the variable may come from a dataset column, a preceding extract/saveAs in this case, or a capture from an earlier case in the same execution plan; also check the variable name spelling (the case page shows a variable check hint when saving steps).",
```

- [ ] **Step 10: Run the test to verify it passes**

Run: `cd /Users/lyq/workdir/codedev/iTest/apps/api && npx vitest run test/plan-var-prompts.test.ts`
Expected: `Test Files  1 passed` / `Tests  3 passed`.

- [ ] **Step 11: Web verify + API typecheck**

Run: `cd /Users/lyq/workdir/codedev/iTest/apps/web && pnpm verify`
Expected: typecheck passes, `i18n:check` reports no missing keys, all web tests pass.

Run: `cd /Users/lyq/workdir/codedev/iTest/apps/api && pnpm typecheck`
Expected: no errors.

- [ ] **Step 12: Commit**

```bash
cd /Users/lyq/workdir/codedev/iTest
git add apps/api/src/agent/prompts/step-dsl-spec.ts apps/api/src/pi/space/tools/stage-tools.ts apps/api/src/pi/space/tools/case-ops-tools.ts apps/api/test/plan-var-prompts.test.ts apps/web/src/i18n/locales/zh-CN/cases.json apps/web/src/i18n/locales/en-US/cases.json apps/web/src/i18n/locales/zh-CN/reports.json apps/web/src/i18n/locales/en-US/reports.json
git commit -m "feat(api,web): the authoring side learns that a variable can come from an earlier case of the plan"
```

---

## Notes for the implementer

- **The table is per plan run, never persisted.** Do not add a table, a column, or a migration. `PlanVarScope` lives in the memory of the process that runs the plan.
- **A failing case exports nothing.** Its captured values stay in its own report (visible there), but they never enter the table.
- **`web_` is reserved.** A captured name starting with `web_` is skipped on purpose (it would shadow the environment's web service origin); the skip is logged.
- **Same name = last write wins**, and both sources are named in the server log.
- **The mobile engine needs no change** — it reads `input.initialVars` directly. Note that mobile business cases are skipped by the plan runner today (`runPlan.ts:435`); that is pre-existing behaviour and this plan does not change it.
- **The plan run detail page gets no new panel.** To see what a run produced, read the producing case's report (the captured values are rendered there).
- **Where each guarantee is proven.** The 「计划变量未产出」 message is proven at the cdp level (Task 2's test): the plan-run test mocks the executor wholesale, so no real `var-missing` is raised inside it. What the plan-run test proves is the *value* half — a passing producer's capture reaches the next group, a failing producer's capture does not (Task 4). The dataset-row aggregation rule (last row wins) is proven in Task 3's dataset case; the variable precedence is proven in Task 1's pure-logic test.
