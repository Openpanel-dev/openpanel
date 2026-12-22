// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { WebhookIntegrationForm } from './webhook-integration';
import { TooltipProvider } from '@/components/ui/tooltip';
import type { RouterOutputs } from '@/trpc/client';

const saveIntegration = vi.fn();
const previewPayload = vi.fn();

// CodeMirror needs layout APIs jsdom lacks.
vi.mock('@/components/json-editor', () => ({
  JsonEditor: ({
    value,
    onChange,
  }: {
    value: string;
    onChange: (value: string) => void;
  }) => (
    <textarea
      aria-label="Expression"
      onChange={(event) => onChange(event.target.value)}
      value={value}
    />
  ),
}));
vi.mock('@/hooks/use-app-params', () => ({
  useAppParams: () => ({ projectId: 'project-1' }),
}));
vi.mock('@/integrations/trpc/react', () => ({
  useTRPC: () => ({
    integration: {
      createOrUpdate: {
        mutationOptions: (options: object) => ({
          ...options,
          mutationFn: saveIntegration,
        }),
      },
      previewWebhookPayload: {
        mutationOptions: () => ({ mutationFn: previewPayload }),
      },
    },
  }),
}));

type IStoredIntegration = NonNullable<RouterOutputs['integration']['get']>;

function storedWebhook(config: Record<string, unknown>): IStoredIntegration {
  return {
    id: 'integration-1',
    name: 'Zapier',
    projectId: 'project-1',
    config: {
      type: 'webhook',
      url: 'https://example.com/hook',
      headers: {},
      ...config,
    },
  } as unknown as IStoredIntegration;
}

function renderForm(defaultValues?: IStoredIntegration): void {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={new QueryClient()}>
      <TooltipProvider>{children}</TooltipProvider>
    </QueryClientProvider>
  );
  render(
    <WebhookIntegrationForm
      defaultValues={defaultValues}
      onSuccess={vi.fn()}
    />,
    { wrapper }
  );
}

beforeEach(() => {
  saveIntegration.mockReset();
  previewPayload.mockReset();
});
afterEach(cleanup);

// Choosing an option in the combobox stalls jsdom for seconds, so the flows
// below start from a stored mode instead of picking one.
describe('WebhookIntegrationForm payload format', () => {
  test('offers Message, Raw event and Custom (JSONata)', () => {
    renderForm();
    fireEvent.click(screen.getByRole('combobox'));
    expect(
      screen.getAllByRole('option').map((option) => option.textContent)
    ).toEqual(['Message', 'Raw event', 'Custom (JSONata)']);
  });

  test('shows the expression editor only for Custom (JSONata)', () => {
    renderForm(storedWebhook({ mode: 'raw' }));
    expect(screen.queryByText('Custom payload (JSONata)')).toBeNull();
    cleanup();
    renderForm(storedWebhook({ mode: 'jsonata', jsonataTemplate: 'name' }));
    expect(screen.getByText('Custom payload (JSONata)')).toBeTruthy();
  });

  test('fills the editor from an example', () => {
    renderForm(storedWebhook({ mode: 'jsonata', jsonataTemplate: 'name' }));
    fireEvent.click(screen.getByRole('button', { name: 'Fixed body' }));
    expect(
      (screen.getByLabelText('Expression') as HTMLTextAreaElement).value
    ).toContain('$millis()');
  });

  test('previews the expression against the sample event', async () => {
    previewPayload.mockResolvedValue({ ok: true, body: { event: 'sign_up' } });
    renderForm(
      storedWebhook({ mode: 'jsonata', jsonataTemplate: '{ "event": name }' })
    );
    fireEvent.click(
      screen.getByRole('button', { name: 'Preview with a sample event' })
    );
    const preview = await screen.findByLabelText('Payload preview');
    expect(JSON.parse(preview.textContent ?? '')).toEqual({ event: 'sign_up' });
    expect(previewPayload.mock.calls[0]?.[0]).toEqual({
      projectId: 'project-1',
      expression: '{ "event": name }',
    });
  });

  test('shows a preview error', async () => {
    previewPayload.mockResolvedValue({
      ok: false,
      error: 'The custom payload expression returned nothing',
    });
    renderForm(storedWebhook({ mode: 'jsonata', jsonataTemplate: 'missing' }));
    fireEvent.click(
      screen.getByRole('button', { name: 'Preview with a sample event' })
    );
    expect((await screen.findByRole('alert')).textContent).toBe(
      'The custom payload expression returned nothing'
    );
  });

  test('requires an expression before saving a Custom payload', async () => {
    renderForm(storedWebhook({ mode: 'jsonata', jsonataTemplate: '' }));
    fireEvent.click(screen.getByRole('button', { name: 'Update' }));
    expect(
      await screen.findByText(
        'Write a JSONata expression for the custom payload'
      )
    ).toBeTruthy();
    expect(saveIntegration).not.toHaveBeenCalled();
  });

  test('saves the expression with the webhook', async () => {
    renderForm(storedWebhook({ mode: 'jsonata', jsonataTemplate: 'name' }));
    fireEvent.change(screen.getByLabelText('Expression'), {
      target: { value: '{ "event": name }' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Update' }));
    await waitFor(() => expect(saveIntegration).toHaveBeenCalledTimes(1));
    const { config } = saveIntegration.mock.calls[0]?.[0] ?? {};
    expect(config.mode).toBe('jsonata');
    expect(config.jsonataTemplate).toBe('{ "event": name }');
  });

  test('describes what Raw event sends', () => {
    renderForm(storedWebhook({ mode: 'raw' }));
    expect(
      screen.getByText(/Sends the notification payload as it is/)
    ).toBeTruthy();
  });

  test('points a stored JavaScript webhook at Raw event and Custom', () => {
    renderForm(
      storedWebhook({
        mode: 'javascript',
        javascriptTemplate: '(payload) => payload',
      })
    );
    expect(
      screen.getByText(/JavaScript payloads are not available/).textContent
    ).toContain('Raw event');
    expect(screen.getByRole('combobox').textContent).toBe(
      'JavaScript (not available)'
    );
    expect(screen.queryByText('Custom payload (JSONata)')).toBeNull();
  });
});
