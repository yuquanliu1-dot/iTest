import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import PlatformBadge from './PlatformBadge';
import '../../i18n';

describe('PlatformBadge', () => {
  it('web 不出徽标（平台默认，留白）', () => {
    const { container } = render(<PlatformBadge platform="web" />);
    expect(container.textContent).toBe('');
  });

  it('desktop 出「桌面端」徽标', () => {
    render(<PlatformBadge platform="desktop" />);
    expect(screen.getByText('桌面端')).toBeTruthy();
  });

  it('mobile 出「移动端」徽标', () => {
    render(<PlatformBadge platform="mobile" />);
    expect(screen.getByText('移动端')).toBeTruthy();
  });

  it('平台缺失/未知值不出徽标（不猜）', () => {
    const { container } = render(<PlatformBadge platform={null} />);
    expect(container.textContent).toBe('');
    const unknown = render(<PlatformBadge platform="android" />);
    expect(unknown.container.textContent).toBe('');
  });
});
