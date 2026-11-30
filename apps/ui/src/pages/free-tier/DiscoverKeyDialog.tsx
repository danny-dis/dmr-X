import { useQuery } from '@tanstack/react-query';
import { CheckCircle2, Loader2, Search } from 'lucide-react';
import * as React from 'react';

import { Button } from '@/components/primitives/Button';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/primitives/Dialog';
import { interpretError } from '@/components/primitives/ErrorState';
import { Field, FieldDescription, FieldLabel } from '@/components/primitives/Field';
import { Input } from '@/components/primitives/Input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/primitives/Select';
import { toast } from '@/components/primitives/Toast';
import { Admin } from '@/lib/admin';
import { useDiscoverProviderModels, type VerifyBatchResult } from '@/lib/queries/usage';
import { keys } from '@/lib/queryClient';
import type { ApiCatalogEntry } from '@/types/api';

type Step = 'enter' | 'discovering' | 'done';

/**
 * Add a key, discover models and show catalog/metadata check outcomes.
 * Discovery and key labels do not establish account billing entitlement.
 */
export function DiscoverKeyDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [templateId, setTemplateId] = React.useState('');
  const [apiKey, setApiKey] = React.useState('');
  const [step, setStep] = React.useState<Step>('enter');
  const [result, setResult] = React.useState<{
    provider: string;
    discovered: number;
    verified: VerifyBatchResult | null;
    verifyError: string | null;
  } | null>(null);

  const discover = useDiscoverProviderModels();

  const catalog = useQuery({
    queryKey: keys.providers.catalog(),
    queryFn: () => Admin.getCatalog(),
    enabled: open,
    staleTime: 5 * 60_000,
  });

  const reset = () => {
    setTemplateId('');
    setApiKey('');
    setStep('enter');
    setResult(null);
  };

  const handleSubmit = async () => {
    if (!templateId || !apiKey.trim()) return;
    setStep('discovering');

    try {
      // 1. Preserve the requested free-tier label, which is not billing proof.
      const activated = await Admin.activateProvider({
        template_id: templateId,
        api_key: apiKey.trim(),
        tier: 'free',
        key_label: 'free-tier',
      });

      const providerId = activated.provider?.id;
      if (!providerId) throw new Error('Provider was created but returned no id');

      // 2. Keep discovery success separate from pricing/availability checks,
      //    including unverified results and per-model or request-level failures.
      const { discovered, verified, verifyError } = await discover.mutateAsync(providerId);

      setResult({
        provider: discovered.provider,
        discovered: discovered.discovered,
        verified,
        verifyError,
      });
      setStep('done');
      toast.success('Free-tier key added', {
        description: `${discovered.provider}: ${discovered.discovered} models discovered.`,
      });
    } catch (err) {
      // Dialog stays open on failure — templateId and apiKey are left as the
      // user entered them so the retry doesn't start from scratch.
      const e = interpretError(err);
      toast.error(e.title, { description: e.description });
      setStep('enter');
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) reset();
        onOpenChange(next);
      }}
    >
      <DialogContent size="md">
        <DialogHeader>
          <DialogTitle>Add a free-tier key</DialogTitle>
          <DialogDescription>
            Discover models and check catalog pricing and metadata availability.
            These checks do not confirm free account access or guarantee routing.
          </DialogDescription>
        </DialogHeader>

        <DialogBody className="space-y-4">
          {step === 'done' && result ? (
            <div className="space-y-3">
              <div className="flex items-center gap-2 text-sm text-success">
                <CheckCircle2 className="size-4" aria-hidden />
                Discovery complete for {result.provider}
              </div>
              <div className="grid grid-cols-2 gap-3 rounded-lg border border-border bg-surface-2 p-3 sm:grid-cols-3">
                <Stat label="Discovered" value={result.discovered} />
                {result.verified && (
                  <>
                    <Stat label="Verified free" value={result.verified.freeCount} tone={result.verified.freeCount > 0 ? 'success' : 'muted'} />
                    <Stat label="Catalog paid/subscription" value={result.verified.paidCount} tone="muted" />
                    <Stat label="Check errors" value={result.verified.errorCount} tone="muted" />
                    <Stat label="Unverified" value={result.verified.unverifiedCount} tone="muted" />
                  </>
                )}
              </div>
              <p role="alert" className="text-xs text-warning">
                Account billing entitlement is not established by these checks.
                Catalog pricing and metadata access do not guarantee free access or routing.
              </p>
              {result.verifyError ? (
                <p className="text-xs text-warning">
                  Models were discovered, but pricing and availability checks did not finish:{' '}
                  {result.verifyError}. Discovery results remain available; check counts are unavailable.
                </p>
              ) : null}
              {result.verified?.models.some((model) => model.error) && (
                <ul aria-label="Model check errors" className="space-y-1 text-xs text-warning">
                  {result.verified.models.filter((model) => model.error).map((model) => (
                    <li key={model.modelId}>
                      <span className="font-medium">{model.modelId}</span>: {model.error}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ) : (
            <>
              <Field>
                <FieldLabel htmlFor="provider">Provider</FieldLabel>
                <Select value={templateId} onValueChange={setTemplateId} disabled={step === 'discovering'}>
                  <SelectTrigger id="provider">
                    <SelectValue placeholder={catalog.isLoading ? 'Loading…' : 'Choose a provider'} />
                  </SelectTrigger>
                  <SelectContent>
                    {(catalog.data?.entries ?? []).map((entry: ApiCatalogEntry) => (
                      <SelectItem key={entry.id} value={entry.id}>
                        {entry.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>

              <Field>
                <FieldLabel htmlFor="apikey">API key</FieldLabel>
                <Input
                  id="apikey"
                  type="password"
                  autoComplete="off"
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  disabled={step === 'discovering'}
                  placeholder="sk-…"
                />
                <FieldDescription>
                  Stored encrypted and tagged as a free-tier key. This label does not verify billing entitlement.
                </FieldDescription>
              </Field>

              {step === 'discovering' && (
                <div
                  className="flex items-center gap-2 rounded-lg border border-border bg-surface-2 p-3 text-sm text-fg-muted"
                  aria-live="polite"
                >
                  <Loader2 className="size-4 animate-spin" aria-hidden />
                  Discovering models and checking metadata availability. This can take a minute for
                  providers with large catalogues.
                </div>
              )}
            </>
          )}
        </DialogBody>

        <DialogFooter>
          {step === 'done' ? (
            <Button onClick={() => { reset(); onOpenChange(false); }}>Done</Button>
          ) : (
            <>
              <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={step === 'discovering'}>
                Cancel
              </Button>
              <Button
                onClick={handleSubmit}
                disabled={!templateId || !apiKey.trim() || step === 'discovering'}
                loading={step === 'discovering'}
                leftIcon={<Search className="size-4" />}
              >
                Add &amp; discover
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function Stat({ label, value, tone }: { label: string; value: number; tone?: 'success' | 'muted' }) {
  return (
    <div>
      <div
        className={
          tone === 'success'
            ? 'text-xl font-semibold tabular-nums text-success'
            : tone === 'muted'
              ? 'text-xl font-semibold tabular-nums text-fg-muted'
              : 'text-xl font-semibold tabular-nums text-fg'
        }
      >
        {value}
      </div>
      <div className="text-2xs text-fg-subtle">{label}</div>
    </div>
  );
}
