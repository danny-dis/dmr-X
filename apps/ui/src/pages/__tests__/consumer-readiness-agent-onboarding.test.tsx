import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router';

import { AgentForm } from '../agents/AgentForm';
import { RuntimePage } from '../Runtime';

const mockUseMcpTools = vi.fn();
const mockUseHealth = vi.fn();
const mockUseAgentInstances = vi.fn();
const mockUseAgentExecutions = vi.fn();
const mockUseAgentSteps = vi.fn();
const mockMutation = vi.fn();

vi.mock('@/lib/queries/mcp', () => ({ useMcpTools: () => mockUseMcpTools() }));
vi.mock('@/lib/queries/dashboard', () => ({ useHealth: () => mockUseHealth() }));
vi.mock('@/lib/queries/agents', () => ({
  useAgentExecutions: (...args: unknown[]) => mockUseAgentExecutions(...args),
  useAgentInstances: () => mockUseAgentInstances(),
  useAgentSteps: (...args: unknown[]) => mockUseAgentSteps(...args),
  useDeleteInstance: () => ({ mutate: mockMutation, isPending: false }),
  useSetInstanceRunning: () => ({ mutate: mockMutation, isPending: false }),
}));
vi.mock('@/store/useLiveStore', () => ({
  useLiveStore: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({ stats: null, connection: 'open', events: [], decisions: [] }),
}));

function renderForm(defaultValues = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <AgentForm
        defaultValues={defaultValues}
        submitLabel="Save agent"
        pending={false}
        error={null}
        onSubmit={vi.fn()}
        onCancel={vi.fn()}
      />
    </QueryClientProvider>,
  );
}

function renderRuntime() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter><RuntimePage /></MemoryRouter>
    </QueryClientProvider>,
  );
}

const instance = {
  id: 'instance-1', agentDefinitionId: 'def-1', tenantId: 'tenant-1', status: 'active',
  configOverride: {}, createdAt: '', updatedAt: '', definitionName: 'Consultant',
  definitionHumanName: 'Consultant', definitionDescription: null, definitionCategory: null,
  definitionIcon: null, definitionModelTier: 'auto', executionCount: 7,
  lastExecutionAt: null, costCents24h: 0,
};

beforeEach(() => {
  vi.clearAllMocks();
  mockUseMcpTools.mockReturnValue({ data: { tools: [] }, isLoading: false });
  mockUseHealth.mockReturnValue({ data: { status: 'degraded' }, isLoading: false });
  mockUseAgentInstances.mockReturnValue({ data: { items: [instance], total: 1 }, isLoading: false, error: null, refetch: vi.fn() });
  mockUseAgentExecutions.mockReturnValue({ data: [], isLoading: false, error: null, refetch: vi.fn() });
  mockUseAgentSteps.mockReturnValue({ data: { items: [] }, isLoading: false, error: null, refetch: vi.fn() });
});

describe('consultancy agent onboarding and runtime truth', () => {
  it('offers optional starter templates and allows a blank start', () => {
    renderForm();
    expect(screen.getByRole('button', { name: /start blank/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /research consultant/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /client support/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /project coordinator/i })).toBeInTheDocument();
  });

  it('applies safe private auto-agentic starter values while leaving them editable', () => {
    renderForm();
    fireEvent.click(screen.getByRole('button', { name: /research consultant/i }));
    expect(screen.getByLabelText('Visibility')).toHaveTextContent(/private/i);
    expect(screen.getByLabelText('Preferred model')).toHaveValue('auto-agentic');
    expect(screen.getByLabelText('System prompt')).not.toHaveValue('');
    expect(screen.getByLabelText('Personality')).not.toHaveValue('');
    expect(screen.getByLabelText('Allowed tools')).toBeInTheDocument();
    expect(screen.getByLabelText('System prompt')).not.toBeDisabled();
  });

  it('requires confirmation before replacing dirty values and preserves them on cancel', () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    renderForm();
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'my-custom-agent' } });
    fireEvent.click(screen.getByRole('button', { name: /research consultant/i }));
    expect(confirm).toHaveBeenCalled();
    expect(screen.getByLabelText('Name')).toHaveValue('my-custom-agent');
    confirm.mockRestore();
  });

  it('does not describe deployed instances as active tasks or inflight executions', () => {
    renderRuntime();
    expect(screen.getByText('Running Instances')).toBeInTheDocument();
    expect(screen.queryByText('Active Tasks')).not.toBeInTheDocument();
    expect(screen.queryByText('In-flight executions')).not.toBeInTheDocument();
    expect(screen.getByText('Gateway: Degraded')).toHaveClass('bg-warning/10');
  });

  it('shows unknown health with a non-success badge', () => {
    mockUseHealth.mockReturnValue({ data: undefined, isLoading: false });
    renderRuntime();
    const badge = screen.getByText('Gateway: Unknown');
    expect(badge).toHaveClass('bg-surface-2/60');
  });
});
