// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { WebhookIntegrationForm } from './webhook-integration';
import { TooltipProvider } from '@/components/ui/tooltip';
import type { RouterOutputs } from '@/trpc/client';

vi.mock('@/hooks/use-app-params', () => ({
  useAppParams: () => ({ projectId: 'project-1' }),
}));
vi.mock('@/integrations/trpc/react', () => ({
  useTRPC: () => ({
    integration: {
      createOrUpdate: {
        mutationOptions: (options: object) => ({
          ...options,
          mutationFn: vi.fn(),
        }),
      },
    },
  }),
}));

type IStoredIntegration = NonNullable<RouterOutputs['integration']['get']>;

const storedJavascriptIntegration = {
  id: 'integration-1',
  name: 'Zapier',
  projectId: 'project-1',
  config: {
    type: 'webhook',
    url: 'https://example.com/hook',
    headers: {},
    mode: 'javascript',
    javascriptTemplate: '(payload) => payload',
  },
} as unknown as IStoredIntegration;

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

afterEach(cleanup);

describe('WebhookIntegrationForm payload format', () => {
  test('offers only the Message format', () => {
    renderForm();
    fireEvent.click(screen.getByRole('combobox'));
    expect(screen.getByRole('option', { name: 'Message' })).toBeTruthy();
    expect(screen.queryByRole('option', { name: 'JavaScript' })).toBeNull();
    expect(screen.queryByText('JavaScript Transform')).toBeNull();
  });

  test('tells a stored JavaScript webhook to switch to Message', () => {
    renderForm(storedJavascriptIntegration);
    expect(
      screen.getByText(/JavaScript payloads are not available/)
    ).toBeTruthy();
    expect(screen.getByRole('combobox').textContent).toBe(
      'JavaScript (not available)'
    );
    expect(screen.queryByText('JavaScript Transform')).toBeNull();
  });
});
