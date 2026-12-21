import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import type { ClickHouseSettings } from '@clickhouse/client';
import { getRedisCache } from '@openpanel/redis';
import { generateSecureId, getSafeJson } from '@openpanel/shared';
import { type ChQueryInput, type ChScope, chQuery } from '../ch-query';
import type { CoreConfig } from '../config';
import type { Logger } from '../logger';
import type { ServiceDeps } from '../services';
import { isRowDataError } from './insert-errors';
import {
  commitBatchScript,
  completeChunkScript,
  dropBatchScript,
  extendLockScript,
  markDoneScript,
  releaseLockScript,
  removeUnderLockScript,
  setAsideScript,
  startBatchScript,
} from './redis-script';

/** What a buffer needs from the boot scope; a test constructs its own. */
export interface BufferDeps {
  /**
   * Each buffer logs under its own name. Injected rather than built here so
   * core instantiates no pino and a test hands in a silent stub instead of
   * spawning one transport worker thread per buffer.
   */
  createLogger(name: string): Logger;
  /**
   * The boot scope's ClickHouse client — the same round-robin/retry proxy
   * every service reaches as `deps.ch`.
   */
  ch: ServiceDeps['ch'];
  /**
   * Asked before every flush. Pausing `cron` from bull-board halts ALL
   * buffer flushing, preserved deliberately as an accepted trade-off.
   */
  isCronPaused(): Promise<boolean>;
  /**
   * The parsed environment: every buffer's batch/chunk/TTL knob, so a test can
   * size a buffer without touching the process environment.
   */
  config: CoreConfig;
}

/**
 * Max number of ch.insert sub-chunks that a single flush may run in parallel.
 * Caps connection-pool usage and worker memory peak. The ClickHouse client
 * pool defaults to 30 connections; with 3 workers and up to ~3 buffers
 * flushing concurrently cluster-wide, a per-flush cap of 5 keeps total
 * in-flight inserts well under the pool.
 */
const DEFAULT_CH_INSERT_CONCURRENCY = 5;

/** One cron run drains as many batches as fit before the next run is due. */
const DRAIN_TIME_BUDGET_MS = 8000;

/**
 * The flush lock is refreshed this many times per TTL. The TTL only has to
 * outlive a crashed worker; a live flush keeps extending it, so a slow
 * ClickHouse can never let a second flush start on the same list.
 */
const LOCK_KEEPALIVE_PER_TTL = 3;

/** How long `whileFlushPaused` waits for a running flush to finish. */
const PAUSE_FLUSH_WAIT_MS = 60_000;
const PAUSE_FLUSH_RETRY_MS = 250;
const QUEUE_SCAN_SLICE = 1000;

/** Newest rejected rows kept per buffer; a replay row can be 1 MB. */
const DEAD_LETTER_CAP = 1000;
/**
 * A rejected row is kept this long at most, twice that once its list goes
 * quiet: within the month a profile deletion promises, whatever it matched.
 */
const DEAD_LETTER_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
/**
 * More rejected rows than this in one chunk is not a bad row but a systemic
 * refusal (code ahead of a migration): stall and alert, quarantine nothing.
 */
const MAX_REJECTED_ROWS_PER_CHUNK = 10;

export interface FlushPhaseTimings {
  lrangeMs?: number;
  /** Time spent in CH SELECT(s) during flush (e.g. profile-buffer's
   *  fetch-existing-profile-for-merge step). Only buffers that read CH
   *  during flush will populate this. */
  chFetchMs?: number;
  /** Parsing and reshaping rows between the read and the insert. */
  transformMs?: number;
  chInsertMs?: number;
  trimMs?: number;
  /** Total time spent inside onFlush (subclass-specific processing) */
  onFlushMs?: number;
}

const FLUSH_PHASES = [
  'lrangeMs',
  'chFetchMs',
  'transformMs',
  'chInsertMs',
  'trimMs',
  'onFlushMs',
] as const satisfies readonly (keyof FlushPhaseTimings)[];

export type FlushTrigger = 'add' | 'cron';

/** The batch a flush is committing, frozen until every chunk of it landed. */
export interface InflightBatch {
  id: string;
  size: number;
  chunkSize: number;
  /** What `toRows` did to the batch, so a retry does the same. */
  transform: string;
  /** Tells the batch apart from rows a flush of an older release left at the head. */
  head: string;
  startedAt: number;
  /** `done:<chunk>` for a stored chunk, `part:<chunk>:<offset>:<length>` for a stored piece of a bisected one. */
  done: Set<string>;
}

export interface CommitBatchOptions<Row> {
  batchSize: number;
  chunkSize: number;
  /** Reads a new batch from the head of the list; defaults to `batchSize` rows. */
  readNewBatch?: () => Promise<string[]>;
  /** Names a configurable `toRows`; a batch is retried with the one it started with. */
  transform?: string;
  /**
   * Turns the batch's lines into rows. Must be deterministic: a retried chunk
   * is only dropped by ClickHouse's block deduplication when byte-identical.
   */
  toRows?: (lines: string[], transform: string) => Promise<Row[]> | Row[];
  insert: (rows: Row[]) => Promise<unknown>;
  /**
   * Runs once every chunk is stored, before the batch leaves the list, with the
   * rows this run set aside (not those an earlier, interrupted run did).
   */
  beforeCommit?: (rejected: ReadonlySet<Row>) => Promise<unknown>;
}

export interface CommittedBatch<Row> {
  lines: string[];
  /** Rows ClickHouse refused in this run, moved to the dead-letter list. */
  rejected: ReadonlySet<Row>;
}

interface RejectedRow {
  row: unknown;
  /** Its position among the batch's rows. */
  index: number;
  error: unknown;
}

interface ChunkInsert<Row> {
  batch: InflightBatch;
  chunkIndex: number;
  insert: (rows: Row[]) => Promise<unknown>;
  rejected: RejectedRow[];
}

const DEFAULT_TRANSFORM = 'none';

/** Two lines, hashed once per batch: cheap, and enough to tell batches apart. */
function headOf(lines: string[]): string {
  return createHash('sha1')
    .update(lines[0] ?? '')
    .update('\n')
    .update(lines.at(-1) ?? '')
    .digest('hex');
}

export interface FlushObservation {
  buffer: string;
  /**
   * - `success`: flush ran and completed without error
   * - `error`: flush ran and threw
   * - `locked`: another worker held the lock (no-op)
   * - `paused`: cron queue paused (no-op)
   */
  result: 'success' | 'error' | 'locked' | 'paused';
  /** What invoked this flush: `add` = fast-path (buffer crossed batchSize), `cron` = periodic scheduler. */
  trigger: FlushTrigger;
  /** Total wall time of the tryFlush call, including lock acquisition. */
  totalMs: number;
  /** Number of rows actually processed by this flush (subclass-reported). */
  rowsProcessed?: number;
  /** LLEN of the buffer's main list captured at flush start. */
  llenAtStart?: number;
  phases?: FlushPhaseTimings;
  /** The batch left in flight by a failed flush. */
  inflight?: {
    size: number;
    chunkSize: number;
    doneChunks: number;
    ageMs: number;
  };
  err?: unknown;
}

export type FlushObserver = (obs: FlushObservation) => void;

export interface AddObservation {
  buffer: string;
  durationMs: number;
  /** True if the add was a no-op (e.g. cached-and-skipped). When set,
   *  prefer not to charge this against add-latency histograms — the call
   *  did almost no work. */
  skipped?: boolean;
  /** Free-form reason label for skipped adds (e.g. 'cached'). */
  skipReason?: string;
}

export type AddObserver = (obs: AddObservation) => void;

export class BaseBuffer {
  name: string;
  logger: Logger;
  lockKey: string;
  /** Seconds. How long a crashed worker's lock blocks the next flush. */
  lockTimeout = 60;
  /**
   * Set by the keepalive when the lock is no longer this flush's: expired
   * (Redis unreachable for longer than the TTL) or taken by someone else.
   * `drainBatches` stops before its next batch, because two flushes on one
   * list insert the same batch twice and then trim a batch nobody inserted.
   */
  private lockLost = false;
  /** Set while `whileFlushPaused` runs its callback. */
  private pauseLockId: string | null = null;
  /** The flush lock this instance holds, '' when none. */
  private activeLockId = '';
  /** Set while only the batch in flight may be committed, not the rest. */
  private onlyInflightBatch = false;
  /**
   * One flush per buffer per process. The Redis lock keeps workers apart; this
   * keeps the cron's concurrent runs apart, so `lockLost` always describes the
   * one flush this instance is running.
   */
  private flushInFlight = false;
  onFlush: () => Promise<void> | void;
  enableParallelProcessing: boolean;

  /**
   * Subclass-reported counts/timings for the in-flight flush. Populated by
   * `reportFlushStats` from within `onFlush` so the base-class observer can
   * include them in the FlushObservation.
   */
  private inflightStats: {
    rowsProcessed?: number;
    phases?: FlushPhaseTimings;
  } = {};

  /** Subclass-set markers for the in-flight add() call. Reset on every
   *  call so a single short-circuit doesn't pollute the next observation. */
  private inflightAddStats: {
    skipped?: boolean;
    skipReason?: string;
  } = {};

  /** The scope's ClickHouse client, for a subclass's insert path. */
  protected resolveCh(): ServiceDeps['ch'] {
    return this.deps.ch;
  }

  /** `chQuery` bound to this buffer's client and its own logger. */
  protected async chQuery<T extends object>(query: ChQueryInput): Promise<T[]> {
    const scope: ChScope = { ch: this.resolveCh(), logger: this.logger };
    return chQuery<T>(scope, query);
  }

  /** Set while a caller needs the rows to be stored, not only accepted. */
  private mustConfirmInserts = false;

  protected getClickhouseSettings(): ClickHouseSettings {
    if (this.deps.config.buffers.asyncInserts) {
      return {
        async_insert: 1,
        wait_for_async_insert: this.mustConfirmInserts ? 1 : 0,
        parallel_view_processing: 1,
      };
    }

    return {};
  }

  /** Flushes in a row that threw; reset by one that succeeds. */
  consecutiveFlushFailures = 0;

  /** Optional hook used by the worker to bridge flushes into Prometheus. */
  public flushObserver: FlushObserver | null = null;

  /** Optional hook for instrumenting add() latency. */
  public addObserver: AddObserver | null = null;

  constructor(
    protected readonly deps: BufferDeps,
    options: {
      name: string;
      onFlush: () => Promise<void>;
      enableParallelProcessing?: boolean;
    }
  ) {
    this.chInsertConcurrency =
      deps.config.buffers.chInsertConcurrency ?? DEFAULT_CH_INSERT_CONCURRENCY;
    this.logger = deps.createLogger(options.name);
    this.name = options.name;
    this.lockKey = `lock:${this.name}`;
    this.onFlush = options.onFlush;
    this.enableParallelProcessing = options.enableParallelProcessing ?? false;
  }

  /**
   * Returns the Redis key of the buffer's main list (the queue of pending
   * rows). Used by base-class methods for ground-truth size and
   * observability. Subclasses MUST override.
   */
  protected getRedisListKey(): string {
    throw new Error(`${this.name}: subclass must override getRedisListKey()`);
  }

  /**
   * Yield control back to the event loop. Use periodically inside CPU-bound
   * loops (parse / merge / sort over N items) so other awaiters — incoming
   * add() calls, BullMQ heartbeats, the /healthz endpoint — can make
   * progress instead of waiting hundreds of milliseconds for the loop to
   * monopolise itself on one flush.
   *
   * Costs ~1ms per call (one event-loop tick); use every 500–1000 items,
   * not every iteration.
   */
  protected yieldToEventLoop(): Promise<void> {
    return new Promise((resolve) => setImmediate(resolve));
  }

  /**
   * Compute how often to yield in a CPU-bound loop over `batchSize`
   * items: target ~20 yields per flush, clamped to a per-buffer band.
   *
   * The band lets each buffer reflect per-item cost:
   * - cheap loops (regex, shallow checks): min=1000, max=5000 → coarse
   * - heavy loops (JSON.parse + deep merge): min=100,  max=1000 → fine
   *
   * Without clamping, small default batchSizes (e.g. profile-buffer's
   * 200) would yield far too often (every ~10 items, dominated by yield
   * overhead) or — with hardcoded `% N` literals where N > batchSize —
   * never yield at all. Both are bad; the band rules out both.
   *
   * @param batchSize total items the loop will process
   * @param opts.min  lower bound for yield interval (default 100)
   * @param opts.max  upper bound for yield interval (default 5000)
   * @param opts.targetYieldsPerFlush  default 20
   */
  protected getYieldInterval(
    batchSize: number,
    opts: { min?: number; max?: number; targetYieldsPerFlush?: number } = {}
  ): number {
    const target = opts.targetYieldsPerFlush ?? 20;
    const min = opts.min ?? 100;
    const max = opts.max ?? 5000;
    return Math.max(min, Math.min(max, Math.ceil(batchSize / target)));
  }

  /**
   * Wrap an array of already-serialized JSONEachRow lines into an
   * object-mode Readable stream that yields the lines as strings. The
   * @clickhouse/client requires object-mode for JSON* formats — but with
   * our custom `json.stringify` in `CLICKHOUSE_OPTIONS` (passes strings
   * through unchanged), the lines reach CH without being re-serialized.
   *
   * Net effect: no JSON.parse on our side, no JSON.stringify on the
   * client's side — the bytes go from Redis to CH's HTTP body
   * essentially unchanged.
   *
   * Caller must guarantee each line is a valid single-line JSON object
   * (the contract when we JSON.stringify(obj) before rpush'ing into
   * Redis). A malformed line will fail the whole CH insert, not just
   * that row.
   */
  protected jsonEachRowStream(lines: string[]): Readable {
    return Readable.from(
      (function* () {
        for (const line of lines) {
          yield line;
        }
      })()
    );
  }

  protected chunks<T>(items: T[], size: number) {
    const chunks: T[][] = [];
    for (let i = 0; i < items.length; i += size) {
      chunks.push(items.slice(i, i + size));
    }
    return chunks;
  }

  /** BUFFER_CH_INSERT_CONCURRENCY, or DEFAULT_CH_INSERT_CONCURRENCY. */
  protected chInsertConcurrency: number;

  /**
   * Run `fn` over `items` with a bounded concurrency. Preserves order of
   * `results`. After the first failure no new item starts, and the call
   * rejects with that error only once the items already running have settled,
   * so nothing is still writing when the caller releases its flush lock.
   */
  protected async parallelLimit<T, R>(
    items: T[],
    fn: (item: T, index: number) => Promise<R>,
    concurrency: number = this.chInsertConcurrency
  ): Promise<R[]> {
    if (items.length === 0) {
      return [];
    }
    if (concurrency <= 1 || items.length === 1) {
      const out: R[] = [];
      for (let i = 0; i < items.length; i++) {
        out.push(await fn(items[i] as T, i));
      }
      return out;
    }
    const results = new Array<R>(items.length);
    let nextIndex = 0;
    const failures: unknown[] = [];
    const worker = async (): Promise<void> => {
      while (failures.length === 0) {
        const idx = nextIndex++;
        if (idx >= items.length) {
          return;
        }
        try {
          results[idx] = await fn(items[idx] as T, idx);
        } catch (error) {
          failures.push(error);
        }
      }
    };
    const workers = Array.from(
      { length: Math.min(concurrency, items.length) },
      () => worker()
    );
    await Promise.all(workers);
    if (failures.length > 0) {
      throw failures[0];
    }
    return results;
  }

  /**
   * Subclasses call this from within onFlush to record what they actually
   * did. The base class includes these in the FlushObservation it emits.
   * Repeated calls in one flush (one per drained batch) add up.
   */
  protected reportFlushStats(stats: {
    rowsProcessed?: number;
    phases?: FlushPhaseTimings;
  }) {
    if (stats.rowsProcessed !== undefined) {
      this.inflightStats.rowsProcessed =
        (this.inflightStats.rowsProcessed ?? 0) + stats.rowsProcessed;
    }
    if (stats.phases) {
      const phases: FlushPhaseTimings = { ...this.inflightStats.phases };
      for (const phase of FLUSH_PHASES) {
        const ms = stats.phases[phase];
        if (ms !== undefined) {
          phases[phase] = (phases[phase] ?? 0) + ms;
        }
      }
      this.inflightStats.phases = phases;
    }
  }

  /**
   * Flushes batch after batch until one comes back short of `batchSize` or the
   * cron run's time budget is spent. Buffers only append on ingest, so the cron
   * has to keep up with a list that grows faster than one batch per run.
   */
  protected async drainBatches(
    batchSize: number,
    processBatch: () => Promise<number>
  ): Promise<void> {
    const deadline = performance.now() + DRAIN_TIME_BUDGET_MS;
    while (performance.now() < deadline && !this.lockLost) {
      const processed = await processBatch();
      if (processed < batchSize || this.onlyInflightBatch) {
        return;
      }
    }
  }

  private get inflightKey(): string {
    return `${this.getRedisListKey()}:inflight`;
  }

  private get deadLetterKey(): string {
    return `${this.getRedisListKey()}:dead`;
  }

  /**
   * Inserts one batch from the head of the list and trims it; returns its
   * lines, none when the list is empty.
   *
   * A batch is frozen in Redis until all of it is stored: a retry re-reads
   * exactly its rows, cut at the same chunk boundaries, and skips the chunks
   * already done. Rows that arrived since wait for the next batch. Re-reading
   * the head instead reshaped the chunks on every retry, so each landed again
   * as a new block that ClickHouse could not recognise as a duplicate.
   */
  protected async commitBatch<Row = string>(
    options: CommitBatchOptions<Row>
  ): Promise<CommittedBatch<Row>> {
    const lrangeStart = performance.now();
    const { batch, lines } = await this.readFrozenOrNewBatch(options);
    const lrangeMs = performance.now() - lrangeStart;
    const rejected = new Set<Row>();
    if (!batch) {
      this.reportFlushStats({ rowsProcessed: 0, phases: { lrangeMs } });
      return { lines, rejected };
    }

    const transformStart = performance.now();
    const rows = options.toRows
      ? await options.toRows(lines, batch.transform)
      : (lines as unknown as Row[]);
    const chunks = this.chunks(rows, batch.chunkSize);
    const pending = chunks
      .map((_, index) => index)
      .filter((index) => !batch.done.has(`done:${index}`));
    // Rows an earlier run set aside, in chunks this run skips; a pending
    // chunk finds its rejected rows again.
    for (const field of batch.done) {
      if (!field.startsWith('rejected:')) {
        continue;
      }
      const index = Number(field.slice('rejected:'.length));
      const chunkIndex = Math.floor(index / batch.chunkSize);
      if (batch.done.has(`done:${chunkIndex}`)) {
        rejected.add(rows[index] as Row);
      }
    }
    const transformMs = performance.now() - transformStart;

    const chStart = performance.now();
    await this.parallelLimit(pending, async (chunkIndex) => {
      const chunk: ChunkInsert<Row> = {
        batch,
        chunkIndex,
        insert: options.insert,
        rejected: [],
      };
      await this.insertIsolatingRejected(chunk, chunks[chunkIndex] as Row[], 0);
      // An interrupted run may have set some of them aside already.
      const unrecorded = chunk.rejected.filter(
        ({ index }) => !batch.done.has(`rejected:${index}`)
      );
      if (unrecorded.length > 0) {
        await this.setAside(batch.id, unrecorded);
      }
      for (const { row } of chunk.rejected) {
        rejected.add(row as Row);
      }
      await this.completeChunk(chunk);
    });
    const chInsertMs = performance.now() - chStart;

    await options.beforeCommit?.(rejected);
    const trimStart = performance.now();
    const committed = await commitBatchScript(
      getRedisCache(),
      [this.lockKey, this.inflightKey, this.getRedisListKey()],
      [this.activeLockId, batch.id, String(batch.size)]
    );
    if (committed !== 1) {
      throw new Error(
        `${this.name}: batch ${batch.id} is no longer this flush's`
      );
    }
    const trimMs = performance.now() - trimStart;

    this.reportFlushStats({
      rowsProcessed: lines.length,
      phases: { lrangeMs, transformMs, chInsertMs, trimMs },
    });
    return { lines, rejected };
  }

  /** The frozen batch if one is in flight, else a new one from the head. */
  private async readFrozenOrNewBatch<Row>(
    options: CommitBatchOptions<Row>
  ): Promise<{ batch: InflightBatch | null; lines: string[] }> {
    const redis = getRedisCache();
    const listKey = this.getRedisListKey();
    const inflight = await this.getInflightBatch();
    if (inflight) {
      const lines = await redis.lrange(listKey, 0, inflight.size - 1);
      const isStillAtHead =
        lines.length === inflight.size && headOf(lines) === inflight.head;
      if (isStillAtHead) {
        this.logger.warn(
          this.describeInflight(inflight),
          `${this.name}: retrying the batch a failed flush left in flight`
        );
        return { batch: inflight, lines };
      }
      // Something other than this protocol trimmed the head: a worker of an
      // older release, or a hand. Its progress marks describe other rows.
      this.logger.error(
        { ...this.describeInflight(inflight), queued: lines.length },
        `${this.name}: in-flight batch is no longer at the head; starting over`
      );
      await dropBatchScript(
        redis,
        [this.lockKey, this.inflightKey],
        [this.activeLockId, inflight.id]
      );
    }

    const lines = options.readNewBatch
      ? await options.readNewBatch()
      : await redis.lrange(listKey, 0, options.batchSize - 1);
    if (lines.length === 0) {
      return { batch: null, lines };
    }
    const batch: InflightBatch = {
      id: generateSecureId('batch'),
      size: lines.length,
      chunkSize: options.chunkSize,
      transform: options.transform ?? DEFAULT_TRANSFORM,
      head: headOf(lines),
      startedAt: Date.now(),
      done: new Set(),
    };
    const started = await startBatchScript(
      redis,
      [this.lockKey, this.inflightKey],
      [
        this.activeLockId,
        'id',
        batch.id,
        'size',
        String(batch.size),
        'chunkSize',
        String(batch.chunkSize),
        'transform',
        batch.transform,
        'head',
        batch.head,
        'startedAt',
        String(batch.startedAt),
      ]
    );
    if (started !== 1) {
      throw new Error(`${this.name}: another flush owns the head of the list`);
    }
    return { batch, lines };
  }

  /** The batch a failed flush left behind, or null. */
  async getInflightBatch(): Promise<InflightBatch | null> {
    const fields = await getRedisCache().hgetall(this.inflightKey);
    const size = Number(fields.size);
    const chunkSize = Number(fields.chunkSize);
    const isComplete =
      Boolean(fields.id && fields.head) && size > 0 && chunkSize > 0;
    if (!isComplete) {
      return null;
    }
    const done = new Set(
      Object.keys(fields).filter(
        (field) =>
          field.startsWith('done:') ||
          field.startsWith('part:') ||
          field.startsWith('rejected:')
      )
    );
    return {
      id: fields.id as string,
      size,
      chunkSize,
      transform: fields.transform ?? DEFAULT_TRANSFORM,
      head: fields.head as string,
      startedAt: Number(fields.startedAt),
      done,
    };
  }

  private describeInflight(batch: InflightBatch) {
    const doneChunks = [...batch.done].filter((field) =>
      field.startsWith('done:')
    ).length;
    return {
      size: batch.size,
      chunkSize: batch.chunkSize,
      doneChunks,
      ageMs: Date.now() - batch.startedAt,
    };
  }

  /** Best-effort: a failed flush is reported even when Redis is down too. */
  private async describeInflightForLog(): Promise<
    FlushObservation['inflight']
  > {
    try {
      const batch = await this.getInflightBatch();
      return batch ? this.describeInflight(batch) : undefined;
    } catch {
      return undefined;
    }
  }

  /** Marks a chunk done and drops rejection marks of rows this run stored. */
  private async completeChunk<Row>(chunk: ChunkInsert<Row>): Promise<void> {
    const { batch, chunkIndex } = chunk;
    const first = chunkIndex * batch.chunkSize;
    const stillRejected = new Set(
      chunk.rejected.map(({ index }) => `rejected:${index}`)
    );
    const stored = [...batch.done].filter((field) => {
      if (!field.startsWith('rejected:') || stillRejected.has(field)) {
        return false;
      }
      const index = Number(field.slice('rejected:'.length));
      return index >= first && index < first + batch.chunkSize;
    });
    const completed = await completeChunkScript(
      getRedisCache(),
      [this.inflightKey],
      [batch.id, `done:${chunkIndex}`, ...stored]
    );
    if (completed === -1) {
      throw new Error(`${this.name}: batch ${batch.id} is no longer in flight`);
    }
  }

  private async markDone(batchId: string, field: string): Promise<void> {
    const marked = await markDoneScript(
      getRedisCache(),
      [this.inflightKey],
      [batchId, field]
    );
    if (marked === -1) {
      throw new Error(`${this.name}: batch ${batchId} is no longer in flight`);
    }
  }

  /**
   * Inserts rows of a chunk; when ClickHouse rejects them, bisects so only the
   * rows it refuses are set aside. Halves are cut the same way on every run
   * and each stored one is marked, so a rerun skips what an interrupted
   * bisect already stored.
   */
  private async insertIsolatingRejected<Row>(
    chunk: ChunkInsert<Row>,
    rows: Row[],
    offset: number,
    isPart = false
  ): Promise<void> {
    const part = `part:${chunk.chunkIndex}:${offset}:${rows.length}`;
    if (isPart && chunk.batch.done.has(part)) {
      return;
    }
    // Sent whole, a block holding stored pieces would store them again.
    const middle = Math.ceil(rows.length / 2);
    if (this.hasStoredPiece(chunk, offset, rows.length)) {
      await this.insertIsolatingRejected(
        chunk,
        rows.slice(0, middle),
        offset,
        true
      );
      await this.insertIsolatingRejected(
        chunk,
        rows.slice(middle),
        offset + middle,
        true
      );
      return;
    }
    try {
      await chunk.insert(rows);
    } catch (error) {
      if (!isRowDataError(error)) {
        throw error;
      }
      if (rows.length === 1) {
        chunk.rejected.push({
          row: rows[0],
          index: chunk.chunkIndex * chunk.batch.chunkSize + offset,
          error,
        });
        if (chunk.rejected.length > MAX_REJECTED_ROWS_PER_CHUNK) {
          throw error;
        }
        return;
      }
      await this.insertIsolatingRejected(
        chunk,
        rows.slice(0, middle),
        offset,
        true
      );
      await this.insertIsolatingRejected(
        chunk,
        rows.slice(middle),
        offset + middle,
        true
      );
      return;
    }
    if (isPart) {
      await this.markDone(chunk.batch.id, part);
    }
  }

  /** Whether an earlier bisect stored a piece inside these rows. */
  private hasStoredPiece<Row>(
    chunk: ChunkInsert<Row>,
    offset: number,
    length: number
  ): boolean {
    const prefix = `part:${chunk.chunkIndex}:`;
    for (const field of chunk.batch.done) {
      if (!field.startsWith(prefix)) {
        continue;
      }
      const [pieceOffset, pieceLength] = field
        .slice(prefix.length)
        .split(':')
        .map(Number);
      const isInside =
        (pieceOffset as number) >= offset &&
        (pieceOffset as number) + (pieceLength as number) <= offset + length;
      if (isInside) {
        return true;
      }
    }
    return false;
  }

  private async setAside(
    batchId: string,
    rejected: RejectedRow[]
  ): Promise<void> {
    const atMs = Date.now();
    const at = new Date(atMs).toISOString();
    const entries = rejected.map(({ row, error }) =>
      JSON.stringify({
        row: typeof row === 'string' ? row : JSON.stringify(row),
        error: error instanceof Error ? error.message : String(error),
        at,
        atMs,
      })
    );
    const fields = rejected.map(({ index }) => `rejected:${index}`);
    const written = await setAsideScript(
      getRedisCache(),
      [this.lockKey, this.inflightKey, this.deadLetterKey],
      [
        this.activeLockId,
        batchId,
        String(DEAD_LETTER_CAP),
        String(atMs - DEAD_LETTER_RETENTION_MS),
        String(DEAD_LETTER_RETENTION_MS / 1000),
        String(fields.length),
        ...fields,
        ...entries,
      ]
    );
    if (written !== 1) {
      throw new Error(`${this.name}: batch ${batchId} is no longer in flight`);
    }
    this.logger.error(
      { rejectedRows: rejected.length, deadLetterKey: this.deadLetterKey },
      `${this.name}: ClickHouse rejected rows; set aside in the dead-letter list`
    );
  }

  /** Rows ClickHouse refused, kept for inspection. */
  async getDeadLetterCount(): Promise<number> {
    return await getRedisCache().llen(this.deadLetterKey);
  }

  /**
   * Drops the dead letters whose row matches, as an erasure must. The row is
   * handed over as queued, so it may not parse. Returns the rows it dropped.
   */
  async removeDeadLetters(
    matches: (row: string) => boolean
  ): Promise<string[]> {
    const redis = getRedisCache();
    const entries = await redis.lrange(this.deadLetterKey, 0, -1);
    const removed: string[] = [];
    for (const entry of new Set(entries)) {
      const queued = getSafeJson<{ row?: unknown }>(entry)?.row;
      const row = typeof queued === 'string' ? queued : entry;
      if (matches(row)) {
        await redis.lrem(this.deadLetterKey, 0, entry);
        removed.push(row);
      }
    }
    return removed;
  }

  /** How long the batch a failed flush left behind has been retried; 0 if none. */
  async getInflightBatchAgeMs(): Promise<number> {
    const startedAt = await getRedisCache().hget(this.inflightKey, 'startedAt');
    return startedAt ? Date.now() - Number(startedAt) : 0;
  }

  /**
   * Ground-truth size of the buffer (LLEN of the Redis list), O(1). No shadow
   * counter: it silently drifts.
   */
  async getBufferSize(): Promise<number> {
    return await getRedisCache().llen(this.getRedisListKey());
  }

  /**
   * Time the body of an `add()` call. Subclasses wrap their work with this
   * so all add latency is reported uniformly via the `addObserver` hook.
   * Subclasses may call `reportAddSkipped(reason)` from inside the fn to
   * mark the call as a no-op (e.g. cached-and-skipped).
   */
  protected async timeAdd<T>(fn: () => Promise<T>): Promise<T> {
    const start = performance.now();
    this.inflightAddStats = {};
    try {
      return await fn();
    } finally {
      try {
        this.addObserver?.({
          buffer: this.name,
          durationMs: performance.now() - start,
          skipped: this.inflightAddStats.skipped,
          skipReason: this.inflightAddStats.skipReason,
        });
      } catch {
        // observer errors must not break add
      }
    }
  }

  /** Mark the in-flight add() as a no-op for observability. */
  protected reportAddSkipped(reason: string) {
    this.inflightAddStats.skipped = true;
    this.inflightAddStats.skipReason = reason;
  }

  private async releaseLock(lockId: string): Promise<void> {
    await releaseLockScript(getRedisCache(), [this.lockKey], [lockId]);
  }

  /** Returns the function that ends the keepalive for this flush. */
  private keepLockAlive(lockId: string): () => void {
    const intervalMs = (this.lockTimeout * 1000) / LOCK_KEEPALIVE_PER_TTL;
    let ownershipLost = false;
    // A renewal still in flight when the flush ends must not touch the flag
    // of the next flush, which may already hold a new lock.
    let stopped = false;
    const interval = setInterval(async () => {
      if (stopped || ownershipLost) {
        return;
      }
      try {
        const extended = await extendLockScript(
          getRedisCache(),
          [this.lockKey],
          [lockId, String(this.lockTimeout)]
        );
        if (stopped || extended === 1) {
          return;
        }
        ownershipLost = true;
        this.lockLost = true;
        this.logger.error(
          { lockKey: this.lockKey },
          'flush lock lost mid-flush; stopping before the next batch'
        );
      } catch (error) {
        if (stopped) {
          return;
        }
        // A failed call says nothing about ownership: the key may still be
        // ours, so keep renewing for the batch in flight and start no new one.
        this.lockLost = true;
        this.logger.error(
          { err: error, lockKey: this.lockKey },
          'flush lock could not be extended; stopping before the next batch'
        );
      }
    }, intervalMs);
    return () => {
      stopped = true;
      clearInterval(interval);
    };
  }

  /**
   * Emit a flush observation to the configured observer and to the structured
   * logger. Catches observer errors so a bad metrics path can never break
   * the worker.
   */
  private emitFlushObservation(obs: FlushObservation): void {
    if (obs.result === 'success') {
      this.consecutiveFlushFailures = 0;
    } else if (obs.result === 'error') {
      this.consecutiveFlushFailures += 1;
    }
    try {
      this.flushObserver?.(obs);
    } catch (error) {
      this.logger.warn({ err: error }, 'flushObserver threw');
    }

    const logPayload = {
      buffer: obs.buffer,
      result: obs.result,
      trigger: obs.trigger,
      totalMs: Math.round(obs.totalMs),
      rowsProcessed: obs.rowsProcessed,
      llenAtStart: obs.llenAtStart,
      lrangeMs:
        obs.phases?.lrangeMs != null
          ? Math.round(obs.phases.lrangeMs)
          : undefined,
      chFetchMs:
        obs.phases?.chFetchMs != null
          ? Math.round(obs.phases.chFetchMs)
          : undefined,
      transformMs:
        obs.phases?.transformMs != null
          ? Math.round(obs.phases.transformMs)
          : undefined,
      chInsertMs:
        obs.phases?.chInsertMs != null
          ? Math.round(obs.phases.chInsertMs)
          : undefined,
      trimMs:
        obs.phases?.trimMs != null ? Math.round(obs.phases.trimMs) : undefined,
      onFlushMs:
        obs.phases?.onFlushMs != null
          ? Math.round(obs.phases.onFlushMs)
          : undefined,
      inflight: obs.inflight,
      consecutiveFailures: this.consecutiveFlushFailures,
    };

    if (obs.result === 'error') {
      this.logger.error(
        { ...logPayload, err: obs.err },
        `Flush failed for ${this.name}`
      );
    } else if (obs.result === 'paused') {
      // Demoted to debug — happens every 10s when intentionally paused
      this.logger.debug(
        logPayload,
        `Flush skipped for ${this.name} (cron paused)`
      );
    } else if (obs.result === 'locked') {
      this.logger.debug(logPayload, `Flush skipped for ${this.name} (locked)`);
    } else {
      this.logger.debug(logPayload, `Flush completed for ${this.name}`);
    }
  }

  async tryFlush(options: { trigger?: FlushTrigger } = {}) {
    const trigger: FlushTrigger = options.trigger ?? 'cron';
    const startedAt = performance.now();
    this.inflightStats = {};

    let llenAtStart: number | undefined;
    try {
      llenAtStart = await this.getBufferSize();
    } catch {
      // best-effort
    }

    const isCronQueuePaused = await this.deps.isCronPaused();
    if (isCronQueuePaused) {
      this.emitFlushObservation({
        buffer: this.name,
        result: 'paused',
        trigger,
        totalMs: performance.now() - startedAt,
        llenAtStart,
      });
      return;
    }

    if (this.enableParallelProcessing) {
      const onFlushStarted = performance.now();
      try {
        await this.onFlush();
        this.emitFlushObservation({
          buffer: this.name,
          result: 'success',
          trigger,
          totalMs: performance.now() - startedAt,
          rowsProcessed: this.inflightStats.rowsProcessed,
          llenAtStart,
          phases: {
            ...this.inflightStats.phases,
            onFlushMs: performance.now() - onFlushStarted,
          },
        });
      } catch (error) {
        this.emitFlushObservation({
          buffer: this.name,
          result: 'error',
          trigger,
          totalMs: performance.now() - startedAt,
          rowsProcessed: this.inflightStats.rowsProcessed,
          llenAtStart,
          phases: {
            ...this.inflightStats.phases,
            onFlushMs: performance.now() - onFlushStarted,
          },
          inflight: await this.describeInflightForLog(),
          err: error,
        });
      }
      return;
    }

    if (this.flushInFlight) {
      this.emitFlushObservation({
        buffer: this.name,
        result: 'locked',
        trigger,
        totalMs: performance.now() - startedAt,
        llenAtStart,
      });
      return;
    }
    this.flushInFlight = true;
    try {
      await this.flushUnderLock(trigger, startedAt, llenAtStart);
    } finally {
      this.flushInFlight = false;
    }
  }

  /**
   * Runs `fn` while no worker flushes this buffer. Ingest keeps appending.
   * Throws when the lock cannot be had, or was lost while `fn` ran: a flush may
   * then have overlapped, so the caller has to run again. With `flushFirst`,
   * what is queued now is in ClickHouse before `fn` starts.
   */
  async whileFlushPaused<T>(
    fn: () => Promise<T>,
    { flushFirst = false }: { flushFirst?: boolean } = {}
  ): Promise<T> {
    const lockId = generateSecureId('lock');
    const deadline = performance.now() + PAUSE_FLUSH_WAIT_MS;
    while (!(await this.acquirePauseLock(lockId))) {
      if (performance.now() > deadline) {
        throw new Error(`${this.name}: flush lock is held by another worker`);
      }
      await new Promise((resolve) => setTimeout(resolve, PAUSE_FLUSH_RETRY_MS));
    }

    this.lockLost = false;
    this.pauseLockId = lockId;
    this.activeLockId = lockId;
    const stopKeepAlive = this.keepLockAlive(lockId);
    try {
      if (flushFirst) {
        await this.flushPastLastRow();
      }
      const result = await fn();
      if (this.lockLost) {
        throw new Error(`${this.name}: flush lock was lost while paused`);
      }
      return result;
    } finally {
      stopKeepAlive();
      this.pauseLockId = null;
      this.activeLockId = '';
      this.flushInFlight = false;
      await this.releaseLock(lockId);
    }
  }

  /** Unlike `tryFlush`, throws unless everything queued now was inserted. */
  async flushQueued(): Promise<void> {
    await this.whileFlushPaused(() => Promise.resolve(), { flushFirst: true });
  }

  /** Ingest keeps appending, so done is when the row that was last has left. */
  private async flushPastLastRow(): Promise<void> {
    const redis = getRedisCache();
    const key = this.getRedisListKey();
    const lastRow = await redis.lindex(key, -1);
    if (lastRow === null) {
      return;
    }
    const deadline = performance.now() + PAUSE_FLUSH_WAIT_MS;
    this.mustConfirmInserts = true;
    try {
      while (performance.now() < deadline && !this.lockLost) {
        await this.onFlush();
        const hasLeft = (await redis.lpos(key, lastRow)) === null;
        if (hasLeft && !this.lockLost) {
          return;
        }
      }
    } finally {
      this.mustConfirmInserts = false;
    }
    throw new Error(`${this.name}: queued rows were not flushed in time`);
  }

  private async acquirePauseLock(lockId: string): Promise<boolean> {
    if (this.flushInFlight) {
      return false;
    }
    this.flushInFlight = true;
    try {
      const acquired = await getRedisCache().set(
        this.lockKey,
        lockId,
        'EX',
        this.lockTimeout,
        'NX'
      );
      this.flushInFlight = acquired === 'OK';
    } catch (error) {
      this.flushInFlight = false;
      throw error;
    }
    return this.flushInFlight;
  }

  /**
   * Drops queued rows. Only inside `whileFlushPaused`: a flush trims the list by
   * count, so removing rows under it would make it trim rows it never inserted.
   * Redis checks the lock with each removal, as it can be lost at any moment.
   */
  protected async removeQueued(
    shouldRemove: (line: string) => boolean
  ): Promise<void> {
    await this.commitInflightBatch();
    const redis = getRedisCache();
    const key = this.getRedisListKey();
    const doomed = new Set<string>();
    for (let start = 0; ; start += QUEUE_SCAN_SLICE) {
      const lines = await redis.lrange(
        key,
        start,
        start + QUEUE_SCAN_SLICE - 1
      );
      for (const line of lines) {
        if (shouldRemove(line)) {
          doomed.add(line);
        }
      }
      if (lines.length < QUEUE_SCAN_SLICE) {
        break;
      }
    }
    for (const line of doomed) {
      const removed = await removeUnderLockScript(
        redis,
        [this.lockKey, key],
        [this.pauseLockId ?? '', line]
      );
      if (removed === -1) {
        throw new Error(`${this.name}: flush lock was lost while paused`);
      }
    }
  }

  /**
   * Removing a row from inside a batch in flight would shift the chunks it
   * has already stored, so that batch is finished first. Only that batch: the
   * rest of the queue keeps waiting, as rows newer than a cut-off must.
   */
  private async commitInflightBatch(): Promise<void> {
    if (!(await this.getInflightBatch())) {
      return;
    }
    this.mustConfirmInserts = true;
    this.onlyInflightBatch = true;
    try {
      await this.onFlush();
    } finally {
      this.mustConfirmInserts = false;
      this.onlyInflightBatch = false;
    }
    if (await this.getInflightBatch()) {
      throw new Error(`${this.name}: the batch in flight could not be stored`);
    }
  }

  private async flushUnderLock(
    trigger: FlushTrigger,
    startedAt: number,
    llenAtStart: number | undefined
  ): Promise<void> {
    const lockId = generateSecureId('lock');
    const acquired = await getRedisCache().set(
      this.lockKey,
      lockId,
      'EX',
      this.lockTimeout,
      'NX'
    );

    if (acquired !== 'OK') {
      this.emitFlushObservation({
        buffer: this.name,
        result: 'locked',
        trigger,
        totalMs: performance.now() - startedAt,
        llenAtStart,
      });
      return;
    }

    this.lockLost = false;
    this.activeLockId = lockId;
    const stopKeepAlive = this.keepLockAlive(lockId);
    const onFlushStarted = performance.now();
    try {
      await this.onFlush();
      this.emitFlushObservation({
        buffer: this.name,
        result: 'success',
        trigger,
        totalMs: performance.now() - startedAt,
        rowsProcessed: this.inflightStats.rowsProcessed,
        llenAtStart,
        phases: {
          ...this.inflightStats.phases,
          onFlushMs: performance.now() - onFlushStarted,
        },
      });
    } catch (error) {
      this.emitFlushObservation({
        buffer: this.name,
        result: 'error',
        trigger,
        totalMs: performance.now() - startedAt,
        rowsProcessed: this.inflightStats.rowsProcessed,
        llenAtStart,
        phases: {
          ...this.inflightStats.phases,
          onFlushMs: performance.now() - onFlushStarted,
        },
        inflight: await this.describeInflightForLog(),
        err: error,
      });
    } finally {
      stopKeepAlive();
      this.activeLockId = '';
      await this.releaseLock(lockId);
    }
  }
}
