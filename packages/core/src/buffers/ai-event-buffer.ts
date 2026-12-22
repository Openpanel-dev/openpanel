// Redis list → ClickHouse `ai_events`. One row per AI event, written after
// its `events` row; a plain passthrough buffer with no merge step.

import { getRedisCache, type Redis } from '@openpanel/redis';
import type { IClickhouseAiEvent } from '../modules/ai/ai.service';
import { TABLE_NAMES } from '../shared/ch-tables';
import { BaseBuffer, type BufferDeps } from './base-buffer';

const DEFAULT_BATCH_SIZE = 1000;
const DEFAULT_CHUNK_SIZE = 500;

export class AiEventBuffer extends BaseBuffer {
  private readonly batchSize =
    this.deps.config.buffers.aiEvent.batchSize ?? DEFAULT_BATCH_SIZE;
  private readonly chunkSize =
    this.deps.config.buffers.aiEvent.chunkSize ?? DEFAULT_CHUNK_SIZE;

  private readonly redisKey = 'ai-event-buffer';
  private readonly redis: Redis;

  constructor(deps: BufferDeps) {
    super(deps, {
      name: 'ai-event',
      onFlush: async () => {
        await this.processBuffer();
      },
    });
    this.redis = getRedisCache();
  }

  async add(row: IClickhouseAiEvent): Promise<void> {
    return this.timeAdd(async () => {
      try {
        await this.redis.rpush(this.redisKey, JSON.stringify(row));
      } catch (error) {
        this.logger.error({ err: error, id: row.id }, 'Failed to add ai event');
      }
    });
  }

  protected getRedisListKey(): string {
    return this.redisKey;
  }

  async processBuffer(): Promise<void> {
    await this.drainBatches(this.batchSize, () => this.processBatch());
  }

  private async processBatch(): Promise<number> {
    const ch = this.resolveCh();
    const { lines } = await this.commitBatch({
      batchSize: this.batchSize,
      chunkSize: this.chunkSize,
      insert: (chunk) =>
        ch.insert({
          table: TABLE_NAMES.ai_events,
          values: this.jsonEachRowStream(chunk),
          format: 'JSONEachRow',
          clickhouse_settings: this.getClickhouseSettings(),
        }),
    });
    return lines.length;
  }
}
