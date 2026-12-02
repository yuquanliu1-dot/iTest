import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

const members = vi.fn();
const usersGet = vi.fn();

vi.mock('../../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/client')>();
  return {
    ...actual,
    api: {
      ...actual.api,
      orgs: { ...actual.api.orgs, members: (...args: unknown[]) => members(...args) },
      users: { ...actual.api.users, get: (...args: unknown[]) => usersGet(...args) },
    },
  };
});

import MemberListTab from './MemberListTab';
import UserDetailPanel from './UserDetailPanel';
import '../../i18n';

/**
 * Regression motive: a failed request used to be swallowed into the same state as "there is nothing here",
 * so an outage looked like an empty member list / an eternal "loading" panel. The failure must be visible
 * and retryable.
 */
describe('member panels surface load failures', () => {
  beforeEach(() => {
    members.mockReset();
    usersGet.mockReset();
  });

  it('MemberListTab: a failed member list shows the error with a retry, not "no members"', async () => {
    members.mockRejectedValue(new Error('boom'));
    render(
      <MemberListTab
        orgId="org-1"
        includeSubtree={false}
        q=""
        page={1}
        pageSize={10}
        reloadToken={0}
        onTotal={() => {}}
        onOpen={() => {}}
      />,
    );
    await waitFor(() => expect(screen.getByText('加载失败')).toBeTruthy());
    expect(screen.queryByText('暂无成员')).toBeNull();

    members.mockResolvedValue({ items: [], total: 0 });
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await waitFor(() => expect(members).toHaveBeenCalledTimes(2));
  });

  it('UserDetailPanel: a failed user detail shows the error instead of loading forever', async () => {
    usersGet.mockRejectedValue(new Error('boom'));
    render(<UserDetailPanel userId="user-1" onBack={() => {}} />);
    await waitFor(() => expect(screen.getByText('加载失败')).toBeTruthy());
    expect(screen.queryByText('加载中…')).toBeNull();
  });
});
