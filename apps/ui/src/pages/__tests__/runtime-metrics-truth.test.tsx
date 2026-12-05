import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { RuntimePage } from '../Runtime';

const mockUseHealth = vi.fn();
const mockUseAgentInstances = vi.fn();
const mockUseAgentExecutions = vi.fn();
const mockUseAgentSteps = vi.fn();
const mockUseDeleteInstance = vi.fn();
const mockUseSetInstanceRunning = vi.fn();

vi.mock('@/lib/queries/dashboard', () => ({ useHealth: () => mockUseHealth() }));
vi.mock('@/lib/queries/agents', () => ({
  useAgentExecutions: (...args: unknown[]) => mockUseAgentExecutions(...args),
  useAgentInstances: () => mockUseAgentInstances(),
  useAgentSteps: (...args: unknown[]) => mockUseAgentSteps(...args),
  useDeleteInstance: () => mockUseDeleteInstance(),
  useSetInstanceRunning: () => mockUseSetInstanceRunning(),
}));
vi.mock('@/store/useLiveStore', () => ({
  useLiveStore: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({ stats: null, connection: 'closed', events: [], decisions: [] }),
}));

const instance = (id: string, status: string) => ({
  id,
  agentDefinitionId: `definition-${id}`,
  tenantId: 'tenant-fixture',
  status,
  configOverride: {},
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  definitionName: `Agent ${id}`,
  definitionHumanName: `Agent ${id}`,
  definitionDescription: null,
  definitionCategory: null,
  definitionIcon: null,
  definitionModelTier: 'default',
  executionCount: 3,
  lastExecutionAt: null,
  costCents24h: 125,
});

function renderRuntime() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter><RuntimePage /></MemoryRouter>
    </QueryClientProvider>,
  );
}

function getTile(label: string) {
  const root = screen.getByText(label).closest('.relative') as HTMLElement | null;
  if (!root) throw new Error(`Could not find StatTile for ${label}`);
  return within(root);
}

beforeEach(() => {
  vi.clearAllMocks();
  mockUseHealth.mockReturnValue({ data: { status: 'ok' }, isLoading: false, isError: false, error: null });
  mockUseAgentInstances.mockReturnValue({
    data: { items: [instance('one', 'active'), instance('two', 'paused')], total: 2 },
    isLoading: false,
    isError: false,
    isStale: false,
    error: null,
    refetch: vi.fn(),
  });
  mockUseAgentExecutions.mockReturnValue({ data: [], isLoading: false, error: null, refetch: vi.fn() });
  mockUseAgentSteps.mockReturnValue({ data: { items: [], total: 0 }, isLoading: false, error: null, refetch: vi.fn() });
  mockUseDeleteInstance.mockReturnValue({ mutate: vi.fn(), isPending: false });
  mockUseSetInstanceRunning.mockReturnValue({ mutate: vi.fn(), isPending: false });
});

describe('Runtime metrics and health truthfulness', () => {
  it('does not substitute deployed instances for the unavailable in-flight task count', () => {
    mockUseHealth.mockReturnValue({ data: { status: 'degraded' }, isLoading: false, isError: false, error: null });
    renderRuntime();

    expect(getTile('Running Instances').getByText('1')).toBeInTheDocument();
    expect(getTile('Task executions').getByText('Unavailable')).toBeInTheDocument();
    expect(getTile('Task executions').getByText(/in-flight execution count unavailable/i)).toBeInTheDocument();
    expect(screen.getByText('Gateway: Degraded')).toHaveClass('bg-warning/10');
  });

  it('shows an actual zero separately from the unavailable task count and missing health', () => {
    mockUseAgentInstances.mockReturnValue({
      data: { items: [], total: 0 }, isLoading: false, isError: false, error: null, refetch: vi.fn(),
    });
    mockUseHealth.mockReturnValue({ data: undefined, isLoading: false, isError: false, error: null });
    renderRuntime();

    expect(getTile('Running Instances').getByText('0')).toBeInTheDocument();
    expect(getTile('Task executions').getByText('Unavailable')).toBeInTheDocument();
    expect(screen.getByText('Gateway: Unknown')).toHaveClass('bg-surface-2/60');
  });

  it('shows loading without green health or a false zero count', () => {
    mockUseHealth.mockReturnValue({ data: undefined, isLoading: true, isError: false, error: null });
    mockUseAgentInstances.mockReturnValue({
      data: undefined, isLoading: true, isError: false, error: null, refetch: vi.fn(),
    });
    renderRuntime();

    expect(screen.getByText('Gateway: Checking health')).toHaveClass('bg-surface-2/60');
    expect(getTile('Task executions').getByText('Unavailable')).toBeInTheDocument();
    expect(screen.queryByText('Gateway: Operational')).not.toBeInTheDocument();
  });

  it('keeps cached instance counts visible and marks them stale after a refresh error', () => {
    mockUseAgentInstances.mockReturnValue({
      data: { items: [instance('one', 'active'), instance('two', 'active')], total: 2 },
      isLoading: false,
      isError: true,
      isStale: true,
      error: new Error('fixture refresh failure'),
      refetch: vi.fn(),
    });
    mockUseHealth.mockReturnValue({
      data: { status: 'ok' }, isLoading: false, isError: true, error: new Error('fixture health refresh failure'),
    });
    renderRuntime();

    expect(getTile('Running Instances').getByText('2')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent(/instance data may be stale/i);
    expect(screen.getByText('Gateway: Operational · stale')).toHaveClass('bg-warning/10');
  });

  it('labels expired instance-query data stale without hiding its last values', () => {
    mockUseAgentInstances.mockReturnValue({
      data: { items: [instance('one', 'active')], total: 1 },
      isLoading: false,
      isError: false,
      isStale: true,
      error: null,
      refetch: vi.fn(),
    });
    renderRuntime();

    expect(getTile('Running Instances').getByText('1')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent(/instance data may be stale/i);
  });

  it('keeps the KPI unavailable when instances fail before any data is loaded', () => {
    mockUseAgentInstances.mockReturnValue({
      data: undefined, isLoading: false, isError: true, error: new Error('fixture instance failure'), refetch: vi.fn(),
    });
    mockUseHealth.mockReturnValue({
      data: undefined, isLoading: false, isError: true, error: new Error('fixture health failure'),
    });
    renderRuntime();

    expect(getTile('Task executions').getByText('Unavailable')).toBeInTheDocument();
    expect(screen.getByText('Gateway: Health unavailable')).toHaveClass('bg-warning/10');
    expect(screen.queryByText('Running Instances')).not.toBeInTheDocument();
    expect(screen.getAllByRole('alert').length).toBeGreaterThan(0);
  });

  it.each([
    ['operational', 'Operational', 'bg-success/10'],
    ['maintenance', 'Maintenance', 'bg-warning/10'],
    ['outage', 'Outage', 'bg-danger/10'],
  ])('maps %s health to a non-misleading badge', (status, label, toneClass) => {
    mockUseHealth.mockReturnValue({ data: { status }, isLoading: false, isError: false, error: null });
    renderRuntime();

    expect(screen.getByText(`Gateway: ${label}`)).toHaveClass(toneClass);
  });
});
