import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CompressionPage } from '../Compression';

const client = vi.hoisted(() => ({ preview: vi.fn(), budgets: vi.fn() }));
vi.mock('@/lib/compression-studio-client', () => ({ compressionStudioClient: client }));
vi.mock('@/lib/queries/compression', () => ({
  useCompressionConfig: () => ({ data: undefined, isLoading: false, error: new Error('No global config access'), refetch: vi.fn() }),
  useCompressionStats: () => ({ data: undefined, isLoading: false, error: null, refetch: vi.fn() }),
  useUpdateCompressionConfig: () => ({ isPending: false, mutateAsync: vi.fn() }),
  useCleanupCompressionCache: () => ({ isPending: false, mutateAsync: vi.fn() }),
}));
const emptyBudget = { generatedAtMs: 1, monthlyEntitlementTokens: null, providers: [], pools: [], unpooledObservations: [], truncated: false };
const output = { engine: 'auto', resolvedEngines: [], stages: [], input: 'fixture', output: 'fixture',
  originalTokens: 2, compressedTokens: 2, saved: 0, ratio: 0,
  tokenBasis: 'characters-divided-by-four', skipped: 'below-threshold' };
const queryClients: QueryClient[] = [];
function mount() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  queryClients.push(queryClient);
  return render(<QueryClientProvider client={queryClient}><MemoryRouter><CompressionPage /></MemoryRouter></QueryClientProvider>);
}
beforeEach(() => { vi.clearAllMocks(); client.budgets.mockResolvedValue(emptyBudget); });
afterEach(() => { cleanup(); queryClients.splice(0).forEach(queryClient => queryClient.clear()); });

describe('Compression routed vertical slices', () => {
  it('reaches Studio and budgets even when live global configuration cannot load', async () => {
    const user = userEvent.setup(); mount();
    expect(screen.getByRole('heading', { name: 'Compression Studio' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save compression settings' })).toBeDisabled();
    await user.click(screen.getByRole('tab', { name: 'Budgets & risk' }));
    expect(await screen.findByText(/No classified provider models/)).toBeInTheDocument();
    expect(screen.getByText(/Monthly entitlement: Unknown/)).toBeInTheDocument();
    expect(screen.getByText(/No authoritative pool identity/)).toBeInTheDocument();
  });
  it('renders preview failure, retries, and invalidates stale output after edits', async () => {
    const user = userEvent.setup();
    client.preview.mockRejectedValueOnce(new Error('Denied')).mockResolvedValueOnce(output);
    mount();
    const input = screen.getByLabelText(/Input text/);
    await user.clear(input); await user.type(input, 'fixture');
    await user.click(screen.getByRole('button', { name: 'Run preview' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Denied');
    await user.click(screen.getByRole('button', { name: 'Run preview' }));
    expect(await screen.findByLabelText('Preview output (complete)')).toHaveValue('fixture');
    expect(client.preview.mock.calls.at(-1)?.[0]).toEqual({ text: 'fixture', engine: 'auto', minTokensToCompress: 100 });
    await user.type(input, ' changed');
    expect(screen.queryByLabelText('Preview output (complete)')).not.toBeInTheDocument();
  });
  it('renders budget failure without displaying stale or assumed allowances', async () => {
    const user = userEvent.setup(); client.budgets.mockRejectedValue(new Error('Unauthorized'));
    mount(); await user.click(screen.getByRole('tab', { name: 'Budgets & risk' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Budget facts unavailable: Unauthorized');
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });
});
