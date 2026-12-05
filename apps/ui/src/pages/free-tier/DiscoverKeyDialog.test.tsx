import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DiscoverKeyDialog } from './DiscoverKeyDialog';

import { useDiscoverProviderModels, type VerifyBatchResult } from '@/lib/queries/usage';
import { keys } from '@/lib/queryClient';

const notices = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('@/components/primitives/Toast', () => ({ toast: notices }));

// Real dialog, hook, Admin and API client; only HTTP/toasts and jsdom's missing
// scroll primitive are boundaries. No backend imports, live state or network.
const clients: QueryClient[] = [];
const requests: Array<{ path: string; init?: RequestInit }> = [];
let batch: VerifyBatchResult;
let batchReply: () => Promise<Response>;
let discoveryCount: number;
let activationFailures: number;
let discoveryFails: boolean;

function model(modelId: string, overrides: Partial<VerifyBatchResult['models'][number]> = {}): VerifyBatchResult['models'][number] {
  return {
    modelId, isFree: false, status: 200, verificationStatus: 'unverified',
    reason: 'Account billing entitlement cannot be verified from metadata.',
    pricingTier: 'unknown', availability: 'available', ...overrides,
  };
}

function json(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
}

function queryClient() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false, gcTime: 0 } } });
  clients.push(client);
  return client;
}

function mountDialog() {
  const onOpenChange = vi.fn();
  const client = queryClient();
  render(<QueryClientProvider client={client}><DiscoverKeyDialog open onOpenChange={onOpenChange} /></QueryClientProvider>);
  return { client, onOpenChange };
}

async function enterKey() {
  const provider = await screen.findByRole('combobox', { name: 'Provider' });
  fireEvent.keyDown(provider, { key: 'ArrowDown' });
  fireEvent.click(await screen.findByRole('option', { name: 'Fixture Provider' }));
  fireEvent.change(screen.getByLabelText('API key'), { target: { value: ' fixture-key ' } });
  expect(screen.getByRole('button', { name: 'Add & discover' })).toBeEnabled();
}

async function finishDiscovery() {
  await enterKey();
  fireEvent.click(screen.getByRole('button', { name: 'Add & discover' }));
  await screen.findByRole('button', { name: 'Done' });
}

function stat(label: string, value: number) {
  const container = screen.getByText(label, { exact: true }).parentElement!;
  expect(within(container).getByText(String(value), { exact: true })).toBeVisible();
}

function noRoutingPromise() {
  expect(document.body).not.toHaveTextContent(/now selectable|confirm it is genuinely free before routing|safe to route/i);
}

beforeEach(() => {
  vi.clearAllMocks();
  requests.length = 0;
  discoveryCount = 2;
  activationFailures = 0;
  discoveryFails = false;
  batch = {
    provider: 'Fixture Provider', providerId: 'provider-fixture', totalModels: 2,
    freeCount: 0, paidCount: 0, errorCount: 0, unverifiedCount: 2,
    models: [model('unknown-a'), model('limited-b', { pricingTier: 'free_with_limits' })],
  };
  batchReply = async () => json(batch);

  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    requests.push({ path, init });
    if (path === '/v1/admin/catalog') return json({ entries: [{ id: 'fixture-template', name: 'Fixture Provider' }] });
    if (path === '/v1/admin/providers/activate') {
      if (activationFailures-- > 0) return json({ message: 'Activation failed' }, 503);
      return json({ success: true, provider: { id: 'provider-fixture', name: 'Fixture Provider' } });
    }
    if (path === '/v1/admin/providers/provider-fixture/discover') {
      if (discoveryFails) return json({ message: 'Discovery failed' }, 503);
      return json({ provider: 'Fixture Provider', discovered: discoveryCount, inserted: discoveryCount, models: [] });
    }
    if (path === '/v1/admin/providers/provider-fixture/verify-free-batch') return batchReply();
    throw new Error(`Unexpected fixture request: ${path}`);
  }));
});

afterEach(() => {
  clients.splice(0).forEach(client => client.clear());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// Radix Select scrolls the focused keyboard option; jsdom has no layout/scroll.
Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, writable: true, value: vi.fn() });

describe('discovery pricing proof consumer (R1)', () => {
  it('keeps successful discovery separate from all-unverified HTTP200 check results', async () => {
    const { onOpenChange } = mountDialog();
    await finishDiscovery();
    stat('Discovered', 2);
    stat('Verified free', 0);
    stat('Catalog paid/subscription', 0);
    stat('Check errors', 0);
    stat('Unverified', 2);
    expect(screen.getByRole('alert')).toHaveTextContent(/account billing entitlement is not established/i);
    expect(screen.getByText(/Discovery complete for Fixture Provider/i)).toBeVisible();
    noRoutingPromise();
    expect(notices.success).toHaveBeenCalledWith('Free-tier key added', { description: 'Fixture Provider: 2 models discovered.' });
    const activation = requests.find(request => request.path.endsWith('/activate'))!;
    expect(JSON.parse(activation.init!.body as string)).toEqual({ template_id: 'fixture-template', api_key: 'fixture-key', tier: 'free', key_label: 'free-tier' });
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('shows the mixed paid/error/unverified partition and individual model failures', async () => {
    discoveryCount = 7;
    batch = {
      ...batch, totalModels: 7, paidCount: 2, errorCount: 2, unverifiedCount: 3,
      models: [
        model('unknown-a'), model('limited-b', { pricingTier: 'free_with_limits' }), model('zero-c', { pricingTier: 'free' }),
        model('paid-d', { pricingTier: 'paid', status: 0, availability: 'unknown' }),
        model('subscription-e', { pricingTier: 'subscription_only', status: 0, availability: 'unknown' }),
        model('throttled-f', { status: 429, availability: 'unavailable', error: 'Model metadata probe returned HTTP 429; billing remains unverified.' }),
        model('failed-g', { status: 0, availability: 'unknown', error: 'Model metadata probe failed' }),
      ],
    };
    mountDialog();
    await finishDiscovery();
    stat('Discovered', 7);
    stat('Verified free', 0);
    stat('Catalog paid/subscription', 2);
    stat('Check errors', 2);
    stat('Unverified', 3);
    const errors = screen.getByRole('list', { name: 'Model check errors' });
    expect(within(errors).getAllByRole('listitem')).toHaveLength(2);
    expect(errors).toHaveTextContent('throttled-f');
    expect(errors).toHaveTextContent('HTTP 429');
    expect(errors).toHaveTextContent('failed-g');
    expect(errors).toHaveTextContent('Model metadata probe failed');
    expect(screen.getByRole('alert')).toHaveTextContent(/account billing entitlement is not established/i);
    noRoutingPromise();
  });

  it('does not promise that introductory or pending checks confirm free access', async () => {
    mountDialog();
    expect(screen.getByRole('dialog')).not.toHaveTextContent(/confirm it is genuinely free before routing/i);
    await enterKey();
    let complete: (() => void) | undefined;
    batchReply = () => new Promise(resolve => { complete = () => resolve(json(batch)); });
    fireEvent.click(screen.getByRole('button', { name: 'Add & discover' }));
    await waitFor(() => expect(complete).toBeTypeOf('function'));
    try {
      expect(screen.getByLabelText('API key')).toBeDisabled();
      expect(screen.getByRole('combobox', { name: 'Provider' })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
      expect(screen.getByRole('dialog')).not.toHaveTextContent(/verifying which are free/i);
    } finally {
      await act(async () => { complete!(); });
    }
    await screen.findByRole('button', { name: 'Done' });
  });

  it('retains discovery success when the batch request fails instead of inventing zero check counts', async () => {
    batchReply = async () => json({ message: 'Check temporarily unavailable' }, 503);
    mountDialog();
    await finishDiscovery();
    stat('Discovered', 2);
    expect(screen.getByText(/Discovery complete for Fixture Provider/i)).toBeVisible();
    expect(screen.getByText(/Check temporarily unavailable/)).toBeVisible();
    expect(screen.getByRole('alert')).toHaveTextContent(/account billing entitlement is not established/i);
    expect(screen.queryByText('Verified free', { exact: true })).not.toBeInTheDocument();
    expect(screen.queryByText('Catalog paid/subscription', { exact: true })).not.toBeInTheDocument();
    noRoutingPromise();
  });

  it.each(['activation', 'discovery'])('preserves key inputs and retry after %s failure', async failure => {
    if (failure === 'activation') activationFailures = 1;
    else discoveryFails = true;
    mountDialog();
    await enterKey();
    fireEvent.click(screen.getByRole('button', { name: 'Add & discover' }));
    await waitFor(() => expect(notices.error).toHaveBeenCalledTimes(1));
    expect(screen.getByLabelText('API key')).toHaveValue(' fixture-key ');
    expect(screen.getByRole('combobox', { name: 'Provider' })).toHaveTextContent('Fixture Provider');
    expect(screen.getByRole('button', { name: 'Add & discover' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled();
    expect(requests.some(request => request.path.endsWith('/verify-free-batch'))).toBe(false);
    discoveryFails = false;
    fireEvent.click(screen.getByRole('button', { name: 'Add & discover' }));
    await screen.findByRole('button', { name: 'Done' });
    expect(notices.success).toHaveBeenCalledTimes(1);
  });

  it('keeps the real hook API models/isFree/evidence contract and cache invalidations', async () => {
    const client = queryClient();
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    const { result } = renderHook(() => useDiscoverProviderModels(), { wrapper });
    let outcome: Awaited<ReturnType<typeof result.current.mutateAsync>> | undefined;
    await act(async () => { outcome = await result.current.mutateAsync('provider-fixture'); });
    expect(outcome!.verified).toEqual(batch);
    expect(outcome!.verified!.models[0]).toMatchObject({ modelId: 'unknown-a', isFree: false, verificationStatus: 'unverified', pricingTier: 'unknown', availability: 'available' });
    expect(outcome!.verified!.unverifiedCount).toBe(2);
    expect(outcome!.verified!.errorCount).toBe(0);
    expect(outcome!.verifyError).toBeNull();
    expect(requests.map(request => request.path)).toEqual(['/v1/admin/providers/provider-fixture/discover', '/v1/admin/providers/provider-fixture/verify-free-batch']);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: keys.models.all });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: keys.freeTier.all });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: keys.providers.all });
  });
});
