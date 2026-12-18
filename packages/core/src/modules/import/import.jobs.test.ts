// Job wiring only; no ClickHouse/Postgres touched.

import { expect, test } from 'bun:test';
import { testCoreConfig } from '../../../test/config-fixture';
import type { AppDeps, Buffers, JobCtx } from '../../context';
import { createRecordingProducers } from '../../jobs/testing';
import { queues } from '../../jobs.registry';
import type { Logger } from '../../logger';
import type { Services } from '../../services';
import { importQueueJobs } from './import.jobs';
import type { createImportService } from './import.service';

function stubLogger(): Logger {
  const noop = () => undefined;
  const logger: Logger = {
    fatal: noop,
    error: noop,
    warn: noop,
    info: noop,
    debug: noop,
    trace: noop,
    child: () => logger,
  };
  return logger;
}

function stubJobCtx(
  importService: Partial<ReturnType<typeof createImportService>>
): JobCtx {
  const services: Services = {
    auth: {} as Services['auth'],
    notification: {} as Services['notification'],
    insight: {} as Services['insight'],
    integration: {} as Services['integration'],
    cohort: {} as Services['cohort'],
    ingest: {} as Services['ingest'],
    gsc: {} as Services['gsc'],
    import: importService as ReturnType<typeof createImportService>,
    organization: {} as Services['organization'],
    onboarding: {} as Services['onboarding'],
    session: {} as Services['session'],
    customEvent: {} as Services['customEvent'],
    event: {} as Services['event'],
    profile: {} as Services['profile'],
    profileDeletion: {} as Services['profileDeletion'],
    group: {} as Services['group'],
    chart: {} as Services['chart'],
    funnel: {} as Services['funnel'],
    conversion: {} as Services['conversion'],
    sankey: {} as Services['sankey'],
    retention: {} as Services['retention'],
    overview: {} as Services['overview'],
    pages: {} as Services['pages'],
    realtime: {} as Services['realtime'],
    misc: {} as Services['misc'],
    report: {} as Services['report'],
    dashboard: {} as Services['dashboard'],
    export: {} as Services['export'],
    share: {} as Services['share'],
    reference: {} as Services['reference'],
    client: {} as Services['client'],
    revenueCat: {} as Services['revenueCat'],
    project: {} as Services['project'],
    user: {} as Services['user'],
    subscription: {} as Services['subscription'],
    salt: {} as Services['salt'],
    conversation: {} as Services['conversation'],
    assistant: {} as Services['assistant'],
    mcp: {} as Services['mcp'],
    ai: {} as Services['ai'],
  };
  return {
    auth: null,
    db: {} as AppDeps['db'],
    prisma: {} as AppDeps['prisma'],
    ch: {} as AppDeps['ch'],
    redis: {} as AppDeps['redis'],
    clients: {} as AppDeps['clients'],
    buffers: {} as Buffers,
    logger: stubLogger(),
    queues: createRecordingProducers(queues).queues,
    config: testCoreConfig(),
    services,
    requestId: 'req_1',
    job: { id: 'job_1', attempt: 0, queue: 'import', name: 'import' },
  };
}

test('the import queue declares exactly the import job', () => {
  expect(Object.keys(importQueueJobs)).toEqual(['import']);
  expect(queues.import.jobs.import).toMatchObject({
    queue: 'import',
    name: 'import',
  });
});

test('import validates its payload', () => {
  expect(() => importQueueJobs.import.payload.parse({})).toThrow();
  expect(importQueueJobs.import.payload.parse({ importId: 'imp_1' })).toEqual({
    importId: 'imp_1',
  });
});

test('import delegates to ctx.services.import.run', async () => {
  const calls: unknown[] = [];
  const ctx = stubJobCtx({
    run: async (importId) => {
      calls.push(importId);
      return { success: true };
    },
  });

  await importQueueJobs.import.handler({
    payload: { importId: 'imp_1' },
    ctx,
  });

  expect(calls).toEqual(['imp_1']);
});
