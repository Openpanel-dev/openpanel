import { useMutation } from '@tanstack/react-query';
import { PlayIcon } from 'lucide-react';
import {
  WEBHOOK_PAYLOAD_EXAMPLES,
  WEBHOOK_PAYLOAD_FIELDS,
} from './webhook-payload-examples';
import { WithLabel } from '@/components/forms/input-with-label';
import { JsonEditor } from '@/components/json-editor';
import { Button } from '@/components/ui/button';
import { useTRPC } from '@/integrations/trpc/react';

const JSONATA_DOCS_URL = 'https://docs.jsonata.org/overview';

function FieldReference() {
  return (
    <details className="text-sm">
      <summary className="cursor-pointer text-muted-foreground">
        Fields you can use
      </summary>
      <dl className="mt-2 grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1">
        {WEBHOOK_PAYLOAD_FIELDS.map(({ field, description }) => (
          <div className="contents" key={field}>
            <dt>
              <code>{field}</code>
            </dt>
            <dd className="text-muted-foreground">{description}</dd>
          </div>
        ))}
      </dl>
      <p className="mt-2 text-muted-foreground">
        For a funnel notification the expression reads the funnel's events, in
        order. See the{' '}
        <a
          className="underline"
          href={JSONATA_DOCS_URL}
          rel="noreferrer"
          target="_blank"
        >
          JSONata documentation
        </a>{' '}
        for the language.
      </p>
    </details>
  );
}

export function WebhookJsonataField({
  projectId,
  value,
  onChange,
  error,
}: {
  projectId: string;
  value: string;
  onChange: (value: string) => void;
  error?: string;
}) {
  const trpc = useTRPC();
  const preview = useMutation(
    trpc.integration.previewWebhookPayload.mutationOptions()
  );
  const previewResult = preview.data;

  const runPreview = () => {
    preview.mutate({ projectId, expression: value });
  };

  return (
    <WithLabel
      error={error}
      hint="Builds the request body from the event with a JSONata expression."
      label="Custom payload (JSONata)"
    >
      <div className="col gap-2">
        <div className="row flex-wrap items-center gap-2">
          <span className="text-muted-foreground text-sm">Start from:</span>
          {WEBHOOK_PAYLOAD_EXAMPLES.map((example) => (
            <Button
              key={example.label}
              onClick={() => onChange(example.expression)}
              size="sm"
              type="button"
              variant="outline"
            >
              {example.label}
            </Button>
          ))}
        </div>
        <JsonEditor
          language="javascript"
          minHeight="200px"
          onChange={onChange}
          placeholder='{ "event": name }'
          value={value}
        />
        <FieldReference />
        <div className="col gap-2">
          <Button
            className="self-start"
            disabled={value.trim() === ''}
            icon={PlayIcon}
            loading={preview.isPending}
            onClick={runPreview}
            type="button"
            variant="outline"
          >
            Preview with a sample event
          </Button>
          {previewResult?.ok === true && (
            <output aria-label="Payload preview">
              <pre className="max-h-64 overflow-auto rounded-md bg-muted p-3 text-xs">
                {JSON.stringify(previewResult.body, null, 2)}
              </pre>
            </output>
          )}
          {previewResult?.ok === false && (
            <p className="text-destructive text-sm" role="alert">
              {previewResult.error}
            </p>
          )}
        </div>
      </div>
    </WithLabel>
  );
}
