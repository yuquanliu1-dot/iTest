import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import ReportStepTimeline, { type StepResult } from './ReportStepTimeline';
import '../../i18n';

/**
 * The report page must show the "actual request sent" together with "the result that came back":
 * sql step → executed SQL + bound params + returned rows; httpRequest step → request line + request headers + response body + response headers.
 * Legacy reports lack sql/params fields → don't render empty blocks (a missing field must not produce a blank heading).
 */
const sqlStep: StepResult = {
  order: 2,
  status: 'passed',
  durationMs: 12,
  sql: {
    dbRef: 'SIEM数据库',
    rowCount: 1,
    durationMs: 10,
    rows: [{ asset_name: 'paas-es-test-02' }],
    sql: 'select count(1) from asmp_asset.asmp_all_asset_infos where host_ip = $1',
    params: ['10.0.0.5'],
  },
};

const httpStep: StepResult = {
  order: 3,
  status: 'passed',
  durationMs: 30,
  http: {
    request: { method: 'GET', url: 'http://192.168.30.123:1688/api/hosts', headers: { accept: '*/*' } },
    response: {
      status: 200,
      statusText: 'OK',
      headers: { 'content-type': 'application/json' },
      bodyText: '{"ok":true}',
      durationMs: 25,
    },
  },
};

describe('ReportStepTimeline · 请求与返回结果同时展示', () => {
  it('sql 步展示实际执行的 SQL、绑定参数与返回行', () => {
    render(<ReportStepTimeline stepResults={[sqlStep]} isRunning={false} />);
    expect(screen.getByText('实际执行的 SQL')).toBeTruthy();
    expect(screen.getByText('select count(1) from asmp_asset.asmp_all_asset_infos where host_ip = $1')).toBeTruthy();
    expect(screen.getByText('绑定参数')).toBeTruthy();
    expect(screen.getByText('返回结果')).toBeTruthy();
    expect(screen.getByText(/paas-es-test-02/)).toBeTruthy();
  });

  it('httpRequest 步展示请求行、响应体与响应头', () => {
    render(<ReportStepTimeline stepResults={[httpStep]} isRunning={false} />);
    expect(screen.getByText('请求行')).toBeTruthy();
    expect(screen.getByText('GET http://192.168.30.123:1688/api/hosts')).toBeTruthy();
    expect(screen.getByText('响应头')).toBeTruthy();
    expect(screen.getByText('{"ok":true}')).toBeTruthy();
  });

  it('老报告无 sql/params 字段 → 不渲染请求块，也不出现空标题', () => {
    const legacy: StepResult = {
      order: 1,
      status: 'passed',
      durationMs: 5,
      sql: { dbRef: 'db', rowCount: 0, durationMs: 3, rows: [] },
    };
    render(<ReportStepTimeline stepResults={[legacy]} isRunning={false} />);
    expect(screen.queryByText('实际执行的 SQL')).toBeNull();
    expect(screen.queryByText('绑定参数')).toBeNull();
    expect(screen.getByText('返回结果')).toBeTruthy();
  });
});

/**
 * The case-level vision verdict (order=-1, no tabIndex) runs after every step of the case, but the timeline groups
 * rows by tabIndex — grouping it into tab #0 rendered it right after the first tab's steps and read as "the
 * assertion ran before the remaining tabs". It must sit in its own block after all tab groups.
 */
describe('ReportStepTimeline · 用例级预期结果的展示位置', () => {
  const steps: StepResult[] = [
    { order: 1, status: 'passed', durationMs: 10, tabIndex: 0, compiled: [{ kind: 'click' }] },
    { order: 2, status: 'passed', durationMs: 10, tabIndex: 1, compiled: [{ kind: 'switchTab' }] },
    {
      order: -1,
      status: 'failed',
      durationMs: 0,
      error: 'case-level vision assert failed: 终态与预期不符',
      visionAssert: { passed: false, reason: '终态与预期不符' },
    },
  ];

  it('用例级判定排在所有标签页分组之后（不并入 tab #0）', () => {
    const { container } = render(<ReportStepTimeline stepResults={steps} isRunning={false} />);
    const groups = Array.from(container.querySelectorAll('div')).filter((d) => /^tab #\d+$/.test(d.textContent ?? ''));
    expect(groups.map((g) => g.textContent)).toEqual(['tab #0', 'tab #1']);
    // The verdict's own header block comes after the last tab group.
    const verdictHeader = Array.from(container.querySelectorAll('div')).find(
      (d) => d.textContent === '用例级预期结果（终态判定）',
    );
    expect(verdictHeader).toBeTruthy();
    const lastTab = groups[groups.length - 1]!;
    expect(
      lastTab.compareDocumentPosition(verdictHeader!) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it('用例级判定不显示成「#-1」序号', () => {
    render(<ReportStepTimeline stepResults={steps} isRunning={false} />);
    expect(screen.queryByText(/#-1/)).toBeNull();
    expect(screen.getAllByText(/终态/).length).toBeGreaterThan(0);
  });
});

/** runCommand step: the report must show the executed command, the exit code and the captured streams. */
const commandStep: StepResult = {
  order: 1,
  status: 'passed',
  durationMs: 40,
  command: {
    host: '默认',
    command: 'tail -n 200 /var/log/app.log | grep -i timeout',
    exitCode: 0,
    stdout: 'timeout detected at 12:00:01',
    stderr: '',
    durationMs: 38,
    assertion: { matched: true, expected: 'timeout', match: 'contains' },
    saved: { varName: 'token', value: 'abc123' },
  },
};

describe('ReportStepTimeline · 命令执行结果', () => {
  it('展示命令原文、退出码与标准输出', () => {
    render(<ReportStepTimeline stepResults={[commandStep]} isRunning={false} />);
    expect(screen.getByText(/退出码 0/)).toBeTruthy();
    expect(screen.getByText('命令')).toBeTruthy();
    expect(screen.getByText('tail -n 200 /var/log/app.log | grep -i timeout')).toBeTruthy();
    expect(screen.getByText('标准输出')).toBeTruthy();
    expect(screen.getByText('timeout detected at 12:00:01')).toBeTruthy();
  });

  it('提取的变量显示为 {{var}} = value', () => {
    render(<ReportStepTimeline stepResults={[commandStep]} isRunning={false} />);
    expect(screen.getByText('{{token}} = abc123')).toBeTruthy();
  });
});
