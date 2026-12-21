import { getRedisCache } from '@openpanel/redis';
import { TABLE_NAMES } from '../shared/ch-tables';
import { BaseBuffer, type BufferDeps } from './base-buffer';

export interface IClickhouseSessionReplayChunk {
  project_id: string;
  session_id: string;
  chunk_index: number;
  started_at: string;
  ended_at: string;
  events_count: number;
  is_full_snapshot: boolean;
  payload: string;
}

const DEFAULT_BATCH_SIZE = 500;
const DEFAULT_CHUNK_SIZE = 500;
/**
 * Chunks average ~270 KB and reach 1 MB, so a batch is bounded in bytes as well
 * as count, and read a few items per LRANGE: one count-sized read once asked
 * Redis for 260 MB, timed out on every retry and let the list grow unbounded.
 */
const READ_SLICE_SIZE = 10;
const MAX_BATCH_BYTES = 8 * 1024 * 1024;
/** One cron run drains as many batches as fit before the next run is due. */
const DRAIN_TIME_BUDGET_MS = 8000;

export class ReplayBuffer extends BaseBuffer {
  private readonly batchSize =
    this.deps.config.buffers.replay.batchSize ?? DEFAULT_BATCH_SIZE;
  private readonly chunkSize =
    this.deps.config.buffers.replay.chunkSize ?? DEFAULT_CHUNK_SIZE;

  private readonly redisKey = 'replay-buffer';

  constructor(deps: BufferDeps) {
    super(deps, {
      name: 'replay',
      onFlush: async () => {
        await this.processBuffer();
      },
    });
  }

  /**
   * Append only. Flushing is the cron's job: an add-triggered flush ran on
   * every API request once a backlog existed, inside the request.
   */
  async add(chunk: IClickhouseSessionReplayChunk) {
    return this.timeAdd(async () => {
      try {
        await getRedisCache().rpush(this.redisKey, JSON.stringify(chunk));
      } catch (error) {
        this.logger.error(
          { err: error },
          'Failed to add replay chunk to buffer'
        );
      }
    });
  }

  protected getRedisListKey(): string {
    return this.redisKey;
  }

  async processBuffer() {
    const deadline = performance.now() + DRAIN_TIME_BUDGET_MS;
    const ch = this.resolveCh();
    while (performance.now() < deadline) {
      // A frozen batch is re-read without `readBatch`, and more may follow it.
      let reachedEnd = false;
      await this.commitBatch({
        batchSize: this.batchSize,
        chunkSize: this.chunkSize,
        readNewBatch: async () => {
          const batch = await this.readBatch();
          reachedEnd = batch.reachedEnd;
          return batch.items;
        },
        // Raw passthrough: each Redis entry is already a JSONEachRow line, and
        // an rrweb chunk's `payload` is 10–100KB, so skipping parse/stringify
        // matters.
        insert: (chunk) =>
          ch.insert({
            table: TABLE_NAMES.session_replay_chunks,
            values: this.jsonEachRowStream(chunk),
            format: 'JSONEachRow',
            clickhouse_settings: this.getClickhouseSettings(),
          }),
      });
      if (reachedEnd) {
        break;
      }
    }
  }

  /** The head of the list, up to `batchSize` items or `MAX_BATCH_BYTES`. */
  private async readBatch(): Promise<{ items: string[]; reachedEnd: boolean }> {
    const redis = getRedisCache();
    const items: string[] = [];
    let bytes = 0;

    while (items.length < this.batchSize && bytes < MAX_BATCH_BYTES) {
      const requested = Math.min(
        READ_SLICE_SIZE,
        this.batchSize - items.length
      );
      const slice = await redis.lrange(
        this.redisKey,
        items.length,
        items.length + requested - 1
      );
      for (const item of slice) {
        items.push(item);
        bytes += Buffer.byteLength(item);
      }
      if (slice.length < requested) {
        return { items, reachedEnd: true };
      }
    }

    return { items, reachedEnd: false };
  }
}
