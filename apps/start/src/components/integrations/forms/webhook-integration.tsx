import { zodResolver } from '@hookform/resolvers/zod';
import { zCreateWebhookIntegration } from '@openpanel/core/modules/integration/integration.constants';
import { useMutation } from '@tanstack/react-query';
import { PlusIcon, TrashIcon } from 'lucide-react';
import { mergeDeepRight, path } from 'ramda';
import { useEffect } from 'react';
import { Controller, useFieldArray, useForm, useWatch } from 'react-hook-form';
import { toast } from 'sonner';
import type { z } from 'zod';
import { WebhookJsonataField } from './webhook-jsonata-field';
import { InputWithLabel, WithLabel } from '@/components/forms/input-with-label';
import { Button } from '@/components/ui/button';
import { Combobox } from '@/components/ui/combobox';
import { Input } from '@/components/ui/input';
import { useAppParams } from '@/hooks/use-app-params';
import { useTRPC } from '@/integrations/trpc/react';
import type { RouterOutputs } from '@/trpc/client';

type IForm = z.infer<typeof zCreateWebhookIntegration>;

const PAYLOAD_FORMATS = [
  { label: 'Message', value: 'message' },
  { label: 'Raw event', value: 'raw' },
  { label: 'Custom (JSONata)', value: 'jsonata' },
] as const;
// Only shown so a saved JavaScript webhook names its current format.
const UNAVAILABLE_JAVASCRIPT_FORMAT = {
  label: 'JavaScript (not available)',
  value: 'javascript',
  disabled: true,
} as const;

const JAVASCRIPT_PAYLOAD_UNAVAILABLE_NOTICE =
  'JavaScript payloads are not available, so this webhook sends nothing. Switch it to Raw event to receive the event as it is, or to Custom (JSONata) to shape the body.';

const RAW_PAYLOAD_HINT =
  'Sends the notification payload as it is: { "type": "event", "event": { … } }, or { "type": "funnel", "funnel": [ … ] } for a funnel.';

const MESSAGE_PAYLOAD_HINT =
  'Sends the notification title and message: { "title": "…", "message": "…" }.';

const PAYLOAD_FORMAT_HINTS = {
  message: MESSAGE_PAYLOAD_HINT,
  raw: RAW_PAYLOAD_HINT,
  jsonata: undefined,
  javascript: undefined,
} as const;

const INVALID_JSONATA_ERROR_PREFIX = 'Invalid JSONata expression';

// Convert Record<string, string> to array format for form
function headersToArray(
  headers: Record<string, string> | undefined
): { key: string; value: string }[] {
  if (!headers || Object.keys(headers).length === 0) {
    return [];
  }
  return Object.entries(headers).map(([key, value]) => ({ key, value }));
}

// Convert array format back to Record<string, string> for API
function headersToRecord(
  headers: { key: string; value: string }[]
): Record<string, string> {
  return headers.reduce(
    (acc, { key, value }) => {
      if (key.trim()) {
        acc[key.trim()] = value;
      }
      return acc;
    },
    {} as Record<string, string>
  );
}

export function WebhookIntegrationForm({
  defaultValues,
  onSuccess,
}: {
  defaultValues?: RouterOutputs['integration']['get'];
  onSuccess: () => void;
}) {
  const { projectId } = useAppParams();

  // Convert headers from Record to array format for form UI
  const defaultHeaders =
    defaultValues?.config && 'headers' in defaultValues.config
      ? headersToArray(defaultValues.config.headers)
      : [];

  const form = useForm<IForm>({
    defaultValues: mergeDeepRight(
      {
        id: defaultValues?.id,
        projectId,
        config: {
          type: 'webhook' as const,
          url: '',
          headers: {},
          mode: 'message' as const,
          jsonataTemplate: undefined,
          javascriptTemplate: undefined,
        },
      },
      defaultValues ?? {}
    ),
    resolver: zodResolver(zCreateWebhookIntegration),
  });

  // Use a separate form for headers array to work with useFieldArray
  const headersForm = useForm<{ headers: { key: string; value: string }[] }>({
    defaultValues: {
      headers: defaultHeaders,
    },
  });

  const headersArray = useFieldArray({
    control: headersForm.control,
    name: 'headers',
  });

  // Watch headers array and sync to main form
  const watchedHeaders = useWatch({
    control: headersForm.control,
    name: 'headers',
  });

  // Sync headers array changes back to main form
  useEffect(() => {
    if (watchedHeaders) {
      const validHeaders = watchedHeaders.filter(
        (h): h is { key: string; value: string } =>
          h !== undefined &&
          typeof h.key === 'string' &&
          typeof h.value === 'string'
      );
      form.setValue('config.headers', headersToRecord(validHeaders), {
        shouldValidate: false,
      });
    }
  }, [watchedHeaders, form]);

  const mode = form.watch('config.mode') ?? 'message';
  const isJavascriptMode = mode === 'javascript';
  const formatItems = isJavascriptMode
    ? [...PAYLOAD_FORMATS, UNAVAILABLE_JAVASCRIPT_FORMAT]
    : [...PAYLOAD_FORMATS];
  const trpc = useTRPC();
  const mutation = useMutation(
    trpc.integration.createOrUpdate.mutationOptions({
      onSuccess,
      onError(error) {
        if (error.data?.code === 'BAD_REQUEST') {
          toast.error(error.message);
          if (error.message.startsWith(INVALID_JSONATA_ERROR_PREFIX)) {
            form.setError('config.jsonataTemplate', {
              type: 'server',
              message: error.message,
            });
          }
        } else {
          toast.error('Failed to create integration');
        }
      },
    })
  );

  const handleSubmit = (values: IForm) => {
    mutation.mutate(values);
  };

  const handleError = () => {
    toast.error('Validation error');
  };

  return (
    <form
      className="col gap-4"
      onSubmit={form.handleSubmit(handleSubmit, handleError)}
    >
      <InputWithLabel
        label="Name"
        placeholder="Eg. Zapier webhook"
        {...form.register('name')}
        error={form.formState.errors.name?.message}
      />
      <InputWithLabel
        label="URL"
        {...form.register('config.url')}
        error={path(['config', 'url', 'message'], form.formState.errors)}
      />

      <WithLabel
        info="Add custom HTTP headers to include with webhook requests"
        label="Headers"
      >
        <div className="col gap-2">
          {headersArray.fields.map((field, index) => (
            <div className="row gap-2" key={field.id}>
              <Input
                placeholder="Header Name"
                {...headersForm.register(`headers.${index}.key`)}
                className="flex-1"
              />
              <Input
                placeholder={defaultValues?.id ? 'Unchanged' : 'Header Value'}
                // Header values are never sent back to the browser, so an edit
                // starts blank and blank means "keep the stored value".
                {...headersForm.register(`headers.${index}.value`)}
                className="flex-1"
              />
              <Button
                className="text-destructive"
                onClick={() => headersArray.remove(index)}
                size="icon"
                type="button"
                variant="ghost"
              >
                <TrashIcon className="h-4 w-4" />
              </Button>
            </div>
          ))}
          <Button
            className="self-start"
            icon={PlusIcon}
            onClick={() => headersArray.append({ key: '', value: '' })}
            type="button"
            variant="outline"
          >
            Add Header
          </Button>
        </div>
      </WithLabel>

      <Controller
        control={form.control}
        name="config.mode"
        render={({ field }) => (
          <WithLabel
            hint={PAYLOAD_FORMAT_HINTS[mode]}
            info="Choose how to format the webhook payload"
            label="Payload Format"
          >
            <Combobox
              {...field}
              className="w-full"
              items={formatItems}
              onChange={field.onChange}
              placeholder="Select format"
              value={field.value ?? 'message'}
            />
            {isJavascriptMode && (
              <p className="mt-1 text-destructive text-sm">
                {JAVASCRIPT_PAYLOAD_UNAVAILABLE_NOTICE}
              </p>
            )}
          </WithLabel>
        )}
      />

      {mode === 'jsonata' && (
        <Controller
          control={form.control}
          name="config.jsonataTemplate"
          render={({ field, fieldState }) => (
            <WebhookJsonataField
              error={fieldState.error?.message}
              onChange={(value) => {
                field.onChange(value);
                form.clearErrors('config.jsonataTemplate');
              }}
              projectId={projectId}
              value={field.value ?? ''}
            />
          )}
        />
      )}

      <Button type="submit">{defaultValues?.id ? 'Update' : 'Create'}</Button>
    </form>
  );
}
