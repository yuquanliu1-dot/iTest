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
