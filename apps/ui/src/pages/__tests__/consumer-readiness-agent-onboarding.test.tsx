import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

import { AgentForm, type AgentFormValues } from '../agents/AgentForm';

vi.mock('@/lib/queries/mcp', () => ({
  useMcpTools: () => ({ data: { tools: [] }, isLoading: false }),
}));

const actions = ['Research consultant', 'Client support', 'Project coordinator', 'Start blank'];
const existing: Partial<AgentFormValues> = {
  name: 'existing-consultant',
  humanName: 'Existing Consultant',
  description: 'Existing description',
  systemPrompt: 'Existing instructions',
  personality: 'Existing tone',
  preferredModel: 'existing-model',
  category: 'legal',
  modelTier: 'premium',
  visibility: 'public',
  allowedTools: ['bash'],
  planMode: true,
  historyCompaction: true,
  verifyOnStop: true,
};

function renderForm(defaultValues?: Partial<AgentFormValues>, pending = false) {
  const onSubmit = vi.fn();
  const result = render(
    <AgentForm defaultValues={defaultValues} submitLabel="Save agent" pending={pending}
      error={null} onSubmit={onSubmit} onCancel={vi.fn()} />,
  );
  return { ...result, onSubmit };
}

beforeEach(() => vi.spyOn(window, 'confirm').mockReturnValue(false));
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('safe consultant-template onboarding', () => {
  it('does not treat registration of blank optional fields as unsaved create edits', async () => {
    renderForm();
    // Allow RHF/controlled fields to settle rather than clicking mid-mount.
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    fireEvent.click(screen.getByRole('button', { name: 'Research consultant' }));
    expect(window.confirm).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Name')).toHaveValue('research-consultant');
  });
  it.each(actions)('preserves pristine edit values without consent: %s', async (action) => {
    const { onSubmit } = renderForm(existing);
    fireEvent.click(screen.getByRole('button', { name: action }));
    expect(window.confirm).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText('Name')).toHaveValue(existing.name);
    expect(screen.getByLabelText('System prompt')).toHaveValue(existing.systemPrompt);
    expect(onSubmit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Save agent' }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][0]).toEqual(existing);
  });

  it.each(actions)('preserves dirty create values when confirmation is declined: %s', (action) => {
    const { onSubmit } = renderForm();
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'unsaved-agent' } });
    fireEvent.click(screen.getByRole('button', { name: action }));
    expect(window.confirm).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText('Name')).toHaveValue('unsaved-agent');
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it.each(actions.slice(0, 3))('applies %s to a pristine create form without submitting', async (action) => {
    const { onSubmit } = renderForm();
    fireEvent.click(screen.getByRole('button', { name: action }));
    expect(window.confirm).not.toHaveBeenCalled();
    expect(screen.getByLabelText('System prompt')).not.toHaveValue('');
    expect(screen.getByLabelText('Personality')).not.toHaveValue('');
    expect(screen.getByLabelText('System prompt')).not.toBeDisabled();
    expect(onSubmit).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('Personality'), { target: { value: 'My custom tone' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save agent' }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][0]).toMatchObject({
      personality: 'My custom tone', preferredModel: 'auto-agentic', modelTier: 'auto',
      visibility: 'private', allowedTools: [], planMode: false,
      historyCompaction: false, verifyOnStop: false,
    });
  });

  it.each(actions.slice(0, 3))('replaces pristine edit values only with affirmative consent: %s', async (action) => {
    vi.mocked(window.confirm).mockReturnValue(true);
    const { onSubmit } = renderForm(existing);
    fireEvent.click(screen.getByRole('button', { name: action }));
    expect(window.confirm).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText('Name')).not.toHaveValue(existing.name);
    expect(onSubmit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Save agent' }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ visibility: 'private', allowedTools: [] });
  });

  it('clears all edit fields and capabilities on an explicitly confirmed blank start', () => {
    vi.mocked(window.confirm).mockReturnValue(true);
    const { onSubmit } = renderForm(existing);
    fireEvent.click(screen.getByRole('button', { name: 'Start blank' }));
    expect(window.confirm).toHaveBeenCalledTimes(1);
    for (const label of ['Name', 'Display name', 'Description', 'System prompt', 'Personality', 'Preferred model']) {
      expect(screen.getByLabelText(label)).toHaveValue('');
    }
    expect(screen.getByLabelText('Visibility')).toHaveTextContent('Private');
    expect(screen.getByRole('button', { name: /No tools/ })).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: /Plan first/ })).not.toBeChecked();
    expect(screen.getByRole('switch', { name: /Compact history/ })).not.toBeChecked();
    expect(screen.getByRole('switch', { name: /Verify on stop/ })).not.toBeChecked();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('requires confirmation before discarding an applied but unsaved starter', () => {
    const { onSubmit } = renderForm();
    fireEvent.click(screen.getByRole('button', { name: 'Research consultant' }));
    fireEvent.click(screen.getByRole('button', { name: 'Start blank' }));
    expect(window.confirm).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText('Name')).toHaveValue('research-consultant');
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it.each(actions)('disables template actions while a save is pending: %s', (action) => {
    const { onSubmit } = renderForm(existing, true);
    const button = screen.getByRole('button', { name: action });
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(window.confirm).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Name')).toHaveValue(existing.name);
    expect(onSubmit).not.toHaveBeenCalled();
  });
});
