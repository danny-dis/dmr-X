import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import App from '../App';
import { Sidebar } from '@/components/layout/Sidebar';
import { TooltipProvider } from '@/components/primitives/Tooltip';
import { CostDashboardPage } from '@/pages/CostDashboard';
import { RequestsPage } from '@/pages/Requests';
import { useUIStore } from '@/store/useUIStore';
import { Admin } from '@/lib/admin';

const mocks = vi.hoisted(() => ({
  apiGet: vi.fn(),
  useHealth: vi.fn(),
  useProviders: vi.fn(),
  useCostDashboard: vi.fn(),
  useUsageHistory: vi.fn(),
  useDashboardStats: vi.fn(),
  useRouteDecisions: vi.fn(),
  useTelemetryEvents: vi.fn(),
  useModels: vi.fn(),
}));

vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  apiGet: mocks.apiGet,
}));
vi.mock('@/lib/queries/dashboard', () => ({
  useHealth: () => mocks.useHealth(),
  useDashboardStats: () => mocks.useDashboardStats(),
  useRouteDecisions: (...args: unknown[]) => mocks.useRouteDecisions(...args),
  useUsageHistory: (...args: unknown[]) => mocks.useUsageHistory(...args),
}));
vi.mock('@/lib/queries/providers', () => ({ useProviders: (...args: unknown[]) => mocks.useProviders(...args) }));
vi.mock('@/lib/queries/usage', () => ({ useCostDashboard: (...args: unknown[]) => mocks.useCostDashboard(...args) }));
vi.mock('@/lib/queries/observability', () => ({ useTelemetryEvents: (...args: unknown[]) => mocks.useTelemetryEvents(...args) }));
vi.mock('@/lib/queries/models', () => ({ useModels: (...args: unknown[]) => mocks.useModels(...args) }));
vi.mock('@/hooks/useLiveStream', () => ({ useLiveStream: vi.fn() }));
vi.mock('@/store/useLiveStore', () => ({
  useLiveStore: (selector: (state: { events: unknown[] }) => unknown) => selector({ events: [] }),
}));

const emptyCostDashboard = {
  period: { start: '', end: '' },
  totalCost: 0,
  freeRequests: 0,
  freeTokens: 0,
  paidCost: 0,
  paidRequests: 0,
  paidTokens: 0,
  costSavings: 0,
  savingsBasis: { method: '', referenceModels: [], warning: null },
  byProvider: {},
  byTenant: [],
  dailyCosts: [],
};

function renderPage(page: ReactNode) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>{page}</MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  useUIStore.getState().reset();
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  });
  mocks.apiGet.mockReset();
  mocks.useHealth.mockReturnValue({ data: { status: 'ok' }, isLoading: false, isError: false, error: null, refetch: vi.fn() });
  mocks.useProviders.mockReturnValue({ data: [], isLoading: false, isError: false, error: null, refetch: vi.fn() });
  mocks.useCostDashboard.mockReturnValue({ data: emptyCostDashboard, isLoading: false, error: null, refetch: vi.fn() });
  mocks.useUsageHistory.mockReturnValue({ data: { points: [], total: 0 }, isLoading: false, error: null, refetch: vi.fn() });
  mocks.useDashboardStats.mockReturnValue({ data: null, isLoading: false, error: null, refetch: vi.fn() });
  mocks.useRouteDecisions.mockReturnValue({ data: [], isLoading: false, error: null, refetch: vi.fn() });
  mocks.useTelemetryEvents.mockReturnValue({ data: [], isLoading: false, error: null, refetch: vi.fn() });
  mocks.useModels.mockReturnValue({ data: [], isLoading: false, error: null, refetch: vi.fn() });
});

describe('Health navigation', () => {
  it.each(['/system-health', '/health'])('renders the existing Health page at %s', async (path) => {
    window.history.replaceState({}, '', path);
    render(<App />);

    expect(await screen.findByText('Component Status')).toBeInTheDocument();
    expect(screen.getByText('Component checks unavailable')).toBeInTheDocument();
    expect(window.location.pathname).toBe('/system-health');
  });

  it('points the sidebar Health destination at the canonical UI route', () => {
    render(
      <TooltipProvider>
        <MemoryRouter initialEntries={['/system-health']}><Sidebar /></MemoryRouter>
      </TooltipProvider>,
    );

    expect(screen.getByRole('link', { name: 'Health' })).toHaveAttribute('href', '/system-health');
    expect(screen.getByRole('link', { name: 'Health' })).toHaveAttribute('aria-current', 'page');
  });

  it('points the Costs Health link at the canonical UI route', () => {
    renderPage(<CostDashboardPage />);
    expect(screen.getByRole('link', { name: 'Health' })).toHaveAttribute('href', '/system-health');
  });

  it('points the Requests Health link at the canonical UI route', () => {
    renderPage(<RequestsPage />);
    expect(screen.getByRole('link', { name: 'Health' })).toHaveAttribute('href', '/system-health');
  });

  it('keeps the gateway health API request on /health', async () => {
    mocks.apiGet.mockResolvedValue({ status: 'ok' });

    await Admin.health();

    expect(mocks.apiGet).toHaveBeenCalledWith('/health');
  });
});
