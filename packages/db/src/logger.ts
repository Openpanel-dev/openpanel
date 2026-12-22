// Duplicates @openpanel/core's `src/pino-logger.ts` on purpose: core depends
// on db, so db importing it would create a cycle. The redaction is shared.

import * as HyperDX from '@hyperdx/node-opentelemetry';
import { redactLogArguments, redactSensitive } from '@openpanel/shared/server';
import pino, { type Logger as PinoLogger } from 'pino';

export type ILogger = PinoLogger;

const logLevel = process.env.LOG_LEVEL ?? 'info';
const silent = process.env.LOG_SILENT === 'true';

// Exactly one shipping path at a time:
// - 'otlp': pino ships via the HyperDX transport (requires HYPERDX_API_KEY).
// - 'stdout': pino writes JSON to stdout; an external collector ships it.
const logExporter =
  process.env.LOG_EXPORTER ?? (process.env.HYPERDX_API_KEY ? 'otlp' : 'stdout');

// Shared by logs and traces so both signals land under the same service
// name in ClickStack (e.g. new-api-production).
function getServiceName(name: string): string {
  return [process.env.LOG_PREFIX, name, process.env.NODE_ENV ?? 'dev']
    .filter(Boolean)
    .join('-');
}

// Same Bun/pino-pretty incompatibility as the `isBun` guard in
// @openpanel/core's `src/pino-logger.ts`; keep in sync by hand.
const isBun = !!process.versions.bun;

export function createLogger({ name }: { name: string }): ILogger {
  const service = getServiceName(name);

  const useHyperDX = logExporter === 'otlp' && !!process.env.HYPERDX_API_KEY;
  const usePretty =
    !(useHyperDX || isBun) && process.env.NODE_ENV !== 'production';

  return pino({
    name: service,
    level: logLevel,
    enabled: !silent,
    formatters: {
      log: (obj) => {
        return redactSensitive(obj) as Record<string, unknown>;
      },
    },
    hooks: {
      logMethod(args, method) {
        method.apply(
          this,
          redactLogArguments(args) as Parameters<typeof method>
        );
      },
    },
    // Keep trace_id/span_id on every line even in stdout mode so trace↔log
    // correlation survives when a collector does the shipping.
    mixin: process.env.HYPERDX_API_KEY
      ? HyperDX.getPinoMixinFunction
      : undefined,
    transport: useHyperDX
      ? HyperDX.getPinoTransport(logLevel, {
          detectResources: true,
          service,
        })
      : usePretty
        ? {
            target: 'pino-pretty',
            options: {
              colorize: true,
              translateTime: 'SYS:standard',
              ignore: 'pid,hostname,service',
            },
          }
        : undefined,
  });
}

export const logger = createLogger({ name: 'db:prisma' });
