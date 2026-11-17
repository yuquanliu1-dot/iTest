import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

// Replace the api environments slice wholesale: only the 4 endpoints exercised here get fakes.
const { envList, createObject, patchObject, probeObject, probeDesktop, testMobile, revealToken, showToast } = vi.hoisted(() => ({
  envList: vi.fn(),
  createObject: vi.fn(),
  patchObject: vi.fn(),
  probeObject: vi.fn(),
  probeDesktop: vi.fn(),
  testMobile: vi.fn(),
  revealToken: vi.fn(),
  showToast: vi.fn(),
}));
vi.mock('../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/client')>();
  return {
    ...actual,
    api: {
      ...actual.api,
      environments: { ...actual.api.environments, list: envList, createObject, patchObject, probeObject, probeDesktop, testMobile, revealToken },
    },
  };
});

// Toasts render through the sonner Toaster (mounted in App.tsx, absent here); capture the store's showToast instead.
// Every consumer in this page's tree only selects s.showToast, so a selector-shaped stub is enough.
vi.mock('../stores/ui', () => ({
  useUIStore: (selector: (s: { showToast: typeof showToast }) => unknown) => selector({ showToast }),
}));

import EnvironmentsPage from './EnvironmentsPage';
import '../i18n';

const mobileObject = {
  id: 'mb-1',
  environmentId: 'env-1',
  objectType: 'mobile',
  label: 'Pixel 7',
  payload: { os: 'android', deviceRef: 'Pixel_7', remoteEndpoint: 'http://10.0.0.5:4310' },
  hasSecret: true,
  isDefault: false,
  createdAt: '',
  updatedAt: '',
};

const desktopObject = {
  id: 'dt-1',
  environmentId: 'env-1',
  objectType: 'desktop',
  label: 'win-node',
  payload: { host: '192.168.30.50', port: 4311, enabled: true },
  hasSecret: false,
  isDefault: true,
  createdAt: '',
  updatedAt: '',
};

const emptyEnv = {
  id: 'env-1',
  projectId: 'p1',
  name: '开发环境',
  isDefault: true,
  objects: [],
  createdAt: '',
  updatedAt: '',
};

function renderEnvironments(objects: unknown[] = []) {
  envList.mockResolvedValue([{ ...emptyEnv, objects }]);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={['/p/p1/environments']}>
        <Routes>
          <Route path="/p/:projectId/environments" element={<EnvironmentsPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('EnvironmentsPage mobile/desktop 环境对象', () => {
  beforeEach(() => {
    envList.mockReset();
    createObject.mockReset();
    patchObject.mockReset();
    probeObject.mockReset();
    probeDesktop.mockReset();
    testMobile.mockReset();
    revealToken.mockReset();
    showToast.mockReset();
    createObject.mockResolvedValue({ ...mobileObject, id: 'new-1' });
  });

  it('mobile 表单：系统分段 + 设备标识/令牌字段，保存带 objectType/payload/label', async () => {
    renderEnvironments();
    // Wait for the query to render (envList being called alone doesn't mean the list markup exists yet)
    fireEvent.click((await screen.findByRole('button', { name: '移动端' })));
    await waitFor(() => expect(screen.getByText('设备标识')).toBeTruthy());
    // Radix single-type ToggleGroup items expose role="radio" with aria-checked
    expect(screen.getByRole('radio', { name: 'iOS' })).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: 'Android' }));
    expect(screen.getByPlaceholderText('如：iPhone 15、Pixel_7')).toBeTruthy();
    // The token now lives in the guide's TokenRow, not as a separate form input
    expect(screen.getByPlaceholderText('点「生成」，生成后立即复制下方命令')).toBeTruthy();

    fireEvent.change(screen.getByPlaceholderText('如：iPhone 15、测试机 A'), { target: { value: 'Pixel 7' } });
    fireEvent.change(screen.getByPlaceholderText('如：iPhone 15、Pixel_7'), { target: { value: 'Pixel_7' } });
    fireEvent.change(screen.getByPlaceholderText('点「生成」，生成后立即复制下方命令'), { target: { value: 'tok-1' } });
    fireEvent.click(screen.getByRole('button', { name: '添加' }));

    await waitFor(() => expect(createObject).toHaveBeenCalled());
    expect(createObject).toHaveBeenCalledWith('env-1', {
      objectType: 'mobile',
      label: 'Pixel 7',
      payload: { os: 'android', deviceRef: 'Pixel_7', token: 'tok-1' },
      isDefault: true,
    });
  });

  it('desktop 表单：主机/端口/启用/令牌字段，端口按数字发送', async () => {
    renderEnvironments();
    fireEvent.click((await screen.findByRole('button', { name: '桌面端' })));
    await waitFor(() => expect(screen.getByText('桌面主机')).toBeTruthy());
    const enabled = screen.getByRole('checkbox', { name: '启用' }) as HTMLInputElement;
    expect(enabled.checked).toBe(true);

    fireEvent.change(screen.getByPlaceholderText('192.168.30.50'), { target: { value: '10.0.0.9' } });
    fireEvent.change(screen.getByPlaceholderText('9444'), { target: { value: '4311' } });
    fireEvent.change(screen.getByPlaceholderText('点「生成」，生成后立即复制下方命令'), { target: { value: 'relay-tk' } });
    fireEvent.click(screen.getByRole('button', { name: '添加' }));

    await waitFor(() => expect(createObject).toHaveBeenCalled());
    expect(createObject).toHaveBeenCalledWith('env-1', {
      objectType: 'desktop',
      label: undefined,
      payload: { host: '10.0.0.9', port: 4311, enabled: true, token: 'relay-tk' },
      isDefault: true,
    });
  });

  it('desktop 表单：端口留空时保存按中继默认端口 9444 发送，不是 0', async () => {
    renderEnvironments();
    fireEvent.click((await screen.findByRole('button', { name: '桌面端' })));
    await waitFor(() => expect(screen.getByText('桌面主机')).toBeTruthy());

    fireEvent.change(screen.getByPlaceholderText('192.168.30.50'), { target: { value: '10.0.0.9' } });
    // The relay port field is left empty on purpose
    expect((screen.getByPlaceholderText('9444') as HTMLInputElement).value).toBe('');
    fireEvent.change(screen.getByPlaceholderText('点「生成」，生成后立即复制下方命令'), { target: { value: 'relay-tk' } });
    fireEvent.click(screen.getByRole('button', { name: '添加' }));

    await waitFor(() => expect(createObject).toHaveBeenCalled());
    expect(createObject).toHaveBeenCalledWith('env-1', {
      objectType: 'desktop',
      label: undefined,
      payload: { host: '10.0.0.9', port: 9444, enabled: true, token: 'relay-tk' },
      isDefault: true,
    });
  });

  it('列表：mobile/desktop 行渲染各自摘要，仅 desktop 行有探测按钮', async () => {
    renderEnvironments([mobileObject, desktopObject]);
    await waitFor(() => expect(envList).toHaveBeenCalled());

    await waitFor(() => expect(screen.getByText('移动端 · Pixel 7')).toBeTruthy());
    expect(screen.getByText('桌面端 · win-node')).toBeTruthy();
    expect(screen.getByText('Pixel_7 · http://10.0.0.5:4310')).toBeTruthy();
    expect(screen.getByText('192.168.30.50:4311')).toBeTruthy();

    const probeButtons = screen.getAllByRole('button', { name: '探测窗口' });
    expect(probeButtons).toHaveLength(1);
  });

  it('desktop 编辑：显示已存令牌回填输入框并放出整条命令，无需重新生成', async () => {
    revealToken.mockResolvedValue({ token: 'stored-relay-token' });
    renderEnvironments([{ ...desktopObject, payload: { host: '10.1.1.5', port: 4311, enabled: true } }]);
    await waitFor(() => expect(screen.getByText('桌面端 · win-node')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: '编辑对象' }));
    await waitFor(() => expect(screen.getByText('桌面主机')).toBeTruthy());

    // Edit mode starts blank (stored token is never echoed on read)
    const tokenInput = screen.getByPlaceholderText('留空保留原令牌；生成后保存会替换原令牌') as HTMLInputElement;
    expect(tokenInput.value).toBe('');
    // Copying the placeholder command is useless, so it is disabled until a token exists
    const placeholderRow = screen.getByText(/RELAY_TOKEN=<先生成令牌> RELAY_PORT=4311/).parentElement as HTMLElement;
    expect((within(placeholderRow).getByRole('button', { name: '复制' }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: '显示已存令牌' }));
    await waitFor(() => expect(revealToken).toHaveBeenCalledWith('dt-1'));
    await waitFor(() => expect(tokenInput.value).toBe('stored-relay-token'));
    const cmdRow = screen.getByText(/RELAY_TOKEN=stored-relay-token RELAY_PORT=4311/).parentElement as HTMLElement;
    expect((within(cmdRow).getByRole('button', { name: '复制' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('desktop 编辑：对象没有已存令牌时回显走 toast，不静默', async () => {
    revealToken.mockResolvedValue({ token: '' });
    renderEnvironments([{ ...desktopObject, payload: { host: '10.1.1.5', port: 4311, enabled: true } }]);
    await waitFor(() => expect(screen.getByText('桌面端 · win-node')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: '编辑对象' }));
    await waitFor(() => expect(screen.getByText('桌面主机')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '显示已存令牌' }));

    await waitFor(() => expect(showToast).toHaveBeenCalledWith('该对象还没有保存过令牌，请先生成并保存', 'error'));
  });

  it('mobile 编辑：显示已存令牌同样回填，代理命令随之完整', async () => {
    revealToken.mockResolvedValue({ token: 'stored-proxy-token' });
    renderEnvironments([mobileObject]);
    await waitFor(() => expect(screen.getByText('移动端 · Pixel 7')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: '编辑对象' }));
    await waitFor(() => expect(screen.getByText('设备标识')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '显示已存令牌' }));

    await waitFor(() => expect(revealToken).toHaveBeenCalledWith('mb-1'));
    await waitFor(() =>
      expect(screen.getByText(/--daemon-auth-token stored-proxy-token/)).toBeTruthy(),
    );
  });

  it('desktop 新增：没有对象 id 时不渲染回显按钮', async () => {
    renderEnvironments();
    fireEvent.click((await screen.findByRole('button', { name: '桌面端' })));
    await waitFor(() => expect(screen.getByText('桌面主机')).toBeTruthy());
    expect(screen.queryByRole('button', { name: '显示已存令牌' })).toBeNull();
  });

  it('探测失败：调用 probeObject，ok:false 把错误文案抛给 toast', async () => {
    probeObject.mockResolvedValue({ ok: false, windows: [], error: '中继连接失败' });
    renderEnvironments([mobileObject, desktopObject]);
    await waitFor(() => expect(screen.getByText('桌面端 · win-node')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: '探测窗口' }));
    await waitFor(() => expect(probeObject).toHaveBeenCalledWith('dt-1'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith('中继连接失败', 'error'));
  });

  it('desktop 编辑：读回回填表单、令牌不回显，保存按 PATCH 且 label 保留', async () => {
    renderEnvironments([{ ...desktopObject, payload: { host: '10.1.1.5', port: 4311, enabled: false } }]);
    await waitFor(() => expect(screen.getByText('桌面端 · win-node')).toBeTruthy());

    // 编辑对象 is the object-row pencil (编辑环境 belongs to the env header row)
    fireEvent.click(screen.getByRole('button', { name: '编辑对象' }));
    await waitFor(() => expect(screen.getByText('桌面主机')).toBeTruthy());

    // Read-back: host/port/label round-trip, enabled:false renders unchecked, token never echoed back
    expect((screen.getByPlaceholderText('192.168.30.50') as HTMLInputElement).value).toBe('10.1.1.5');
    expect((screen.getByPlaceholderText('9444') as HTMLInputElement).value).toBe('4311');
    expect((screen.getByPlaceholderText('如：iPhone 15、测试机 A') as HTMLInputElement).value).toBe('win-node');
    const enabled = screen.getByRole('checkbox', { name: '启用' }) as HTMLInputElement;
    expect(enabled.checked).toBe(false);
    expect((screen.getByPlaceholderText('留空保留原令牌；生成后保存会替换原令牌') as HTMLInputElement).value).toBe('');

    fireEvent.change(screen.getByPlaceholderText('192.168.30.50'), { target: { value: '10.1.1.9' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => expect(patchObject).toHaveBeenCalled());
    expect(patchObject).toHaveBeenCalledWith('dt-1', {
      label: 'win-node',
      payload: { host: '10.1.1.9', port: 4311, enabled: false },
    });
  });

  it('desktop 弹窗：指引块渲染，生成 48 位令牌回显命令，RELAY_PORT 跟随端口字段', async () => {
    renderEnvironments();
    fireEvent.click((await screen.findByRole('button', { name: '桌面端' })));
    await waitFor(() => expect(screen.getByText('桌面主机')).toBeTruthy());

    expect(screen.getByText('接入指引 · 3 步')).toBeTruthy();
    expect(screen.getByText(/<先生成令牌>/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '生成' }));
    const tokenInput = screen.getByPlaceholderText('点「生成」，生成后立即复制下方命令') as HTMLInputElement;
    expect(tokenInput.value).toMatch(/^[0-9a-f]{48}$/);
    expect(screen.getByText(new RegExp(tokenInput.value))).toBeTruthy();

    fireEvent.change(screen.getByPlaceholderText('9444'), { target: { value: '5555' } });
    expect(screen.getByText(/RELAY_PORT=5555/)).toBeTruthy();
  });

  it('desktop 弹窗：OS 切到 Windows 后命令变 cmd 多行 set 写法，切回恢复单行', async () => {
    renderEnvironments();
    fireEvent.click((await screen.findByRole('button', { name: '桌面端' })));
    await waitFor(() => expect(screen.getByText('桌面主机')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '生成' }));
    const tokenInput = screen.getByPlaceholderText('点「生成」，生成后立即复制下方命令') as HTMLInputElement;
    expect(tokenInput.value).toMatch(/^[0-9a-f]{48}$/);

    // Radix single-type ToggleGroup items expose role="radio" (same as the OS segment above)
    fireEvent.click(screen.getByRole('radio', { name: 'Windows (cmd)' }));
    // One executable line: the user pastes the whole thing into cmd. Every assignment is quoted —
    // bare `set K=V && next` keeps the space before && inside the value (trailing space on the
    // token → relay denies every request).
    expect(
      screen.getByText(
        `set "RELAY_TOKEN=${tokenInput.value}" && set "RELAY_PORT=9444" && set "CDP_PORT=9333" && node relay.mjs`,
      ),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole('radio', { name: 'macOS / Linux' }));
    expect(screen.getByText(new RegExp(`RELAY_TOKEN=${tokenInput.value} RELAY_PORT=9444`))).toBeTruthy();
    expect(screen.queryByText(/set "RELAY_TOKEN=/)).toBeNull();
  });

  it('desktop 弹窗探测：失败行内显示原始错误 + 下一步提示', async () => {
    probeDesktop.mockResolvedValue({ ok: false, windows: [], error: 'connect ECONNREFUSED 10.0.0.9:9444' });
    renderEnvironments();
    fireEvent.click((await screen.findByRole('button', { name: '桌面端' })));
    await waitFor(() => expect(screen.getByText('桌面主机')).toBeTruthy());
    fireEvent.change(screen.getByPlaceholderText('192.168.30.50'), { target: { value: '10.0.0.9' } });
    // The generated token must reach the request — the relay rejects a probe without it.
    fireEvent.click(screen.getByRole('button', { name: '生成' }));
    const tokenInput = screen.getByPlaceholderText('点「生成」，生成后立即复制下方命令') as HTMLInputElement;
    expect(tokenInput.value).toMatch(/^[0-9a-f]{48}$/);
    fireEvent.click(screen.getByRole('button', { name: '探测窗口' }));

    await waitFor(() => expect(probeDesktop).toHaveBeenCalledWith({ objectId: undefined, host: '10.0.0.9', port: 9444, token: tokenInput.value }));
    await waitFor(() => expect(screen.getByText(/ECONNREFUSED/)).toBeTruthy());
    expect(screen.getByText(/中继\/代理没启动/)).toBeTruthy();
  });

  it('desktop 弹窗探测：HTTP 级失败（异常）也走 toast，不静默', async () => {
    probeDesktop.mockRejectedValue(new Error('boom'));
    renderEnvironments();
    fireEvent.click((await screen.findByRole('button', { name: '桌面端' })));
    await waitFor(() => expect(screen.getByText('桌面主机')).toBeTruthy());
    fireEvent.change(screen.getByPlaceholderText('192.168.30.50'), { target: { value: '10.0.0.9' } });
    fireEvent.click(screen.getByRole('button', { name: '探测窗口' }));

    await waitFor(() => expect(probeDesktop).toHaveBeenCalled());
    await waitFor(() => expect(showToast).toHaveBeenCalledWith('boom', 'error'));
  });

  it('desktop 弹窗探测：成功显示窗口数', async () => {
    probeDesktop.mockResolvedValue({ ok: true, windows: [{ title: 'w1', url: 'about:blank' }] });
    renderEnvironments();
    fireEvent.click((await screen.findByRole('button', { name: '桌面端' })));
    await waitFor(() => expect(screen.getByText('桌面主机')).toBeTruthy());
    fireEvent.change(screen.getByPlaceholderText('192.168.30.50'), { target: { value: '10.0.0.9' } });
    fireEvent.click(screen.getByRole('button', { name: '探测窗口' }));
    await waitFor(() => expect(screen.getByText('连接成功 · 1 个窗口')).toBeTruthy());
  });

  it('mobile 弹窗：指引块渲染，系统切换更新需求行，生成 64 位令牌回显代理命令', async () => {
    renderEnvironments();
    fireEvent.click((await screen.findByRole('button', { name: '移动端' })));
    await waitFor(() => expect(screen.getByText('设备标识')).toBeTruthy());

    expect(screen.getByText('远程设备机接入指引 · 3 步')).toBeTruthy();
    expect(screen.getByText('npm i -g agent-device@0.21.23')).toBeTruthy();
    expect(screen.getByText(/macOS \+ Xcode/)).toBeTruthy();

    fireEvent.click(screen.getByRole('radio', { name: 'Android' }));
    expect(screen.getByText(/Android SDK/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '生成' }));
    const tokenInput = screen.getByPlaceholderText('点「生成」，生成后立即复制下方命令') as HTMLInputElement;
    expect(tokenInput.value).toMatch(/^[0-9a-f]{64}$/);
    expect(screen.getByText(new RegExp(tokenInput.value))).toBeTruthy();
    expect(screen.getByText(/--daemon-auth-token/)).toBeTruthy();
  });

  it('mobile 测试连接：端点为空置灰；填写后可点，成功显示延迟', async () => {
    testMobile.mockResolvedValue({ ok: true, latencyMs: 34 });
    renderEnvironments();
    fireEvent.click((await screen.findByRole('button', { name: '移动端' })));
    await waitFor(() => expect(screen.getByText('设备标识')).toBeTruthy());

    expect((screen.getByRole('button', { name: '测试连接' }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(screen.getByPlaceholderText('如：http://10.0.0.5:4310，留空则用本机模拟器'), { target: { value: 'http://10.0.0.5:4310' } });
    expect((screen.getByRole('button', { name: '测试连接' }) as HTMLButtonElement).disabled).toBe(false);

    // The generated token must reach the request — the proxy rejects a non-loopback endpoint without it.
    fireEvent.click(screen.getByRole('button', { name: '生成' }));
    const tokenInput = screen.getByPlaceholderText('点「生成」，生成后立即复制下方命令') as HTMLInputElement;
    expect(tokenInput.value).toMatch(/^[0-9a-f]{64}$/);

    fireEvent.click(screen.getByRole('button', { name: '测试连接' }));
    await waitFor(() => expect(testMobile).toHaveBeenCalledWith({ objectId: undefined, endpoint: 'http://10.0.0.5:4310', token: tokenInput.value }));
    await waitFor(() => expect(screen.getByText('连接成功 · 34ms')).toBeTruthy());
  });

  it('行探测 toast：可映射错误拼出「探测失败 · 原始错误 —— 提示」', async () => {
    probeObject.mockResolvedValue({ ok: false, windows: [], error: 'connect ECONNREFUSED 192.168.30.50:9444' });
    renderEnvironments([mobileObject, desktopObject]);
    await waitFor(() => expect(screen.getByText('桌面端 · win-node')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: '探测窗口' }));
    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(
        '探测失败 · connect ECONNREFUSED 192.168.30.50:9444 —— 中继/代理没启动，或地址端口填错——在目标机执行第 ② 步命令后再试（RELAY_PORT / 代理端口要与表单一致）',
        'error',
      ),
    );
  });
});
