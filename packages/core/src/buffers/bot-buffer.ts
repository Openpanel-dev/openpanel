import { getRedisCache, type Redis } from '@openpanel/redis';
import type { IClickhouseBotEvent } from '../modules/event/event.service';
import { TABLE_NAMES } from '../shared/ch-tables';
import { BaseBuffer, type BufferDeps } from './base-buffer';

const DEFAULT_BATCH_SIZE = 1000;

export class BotBuffer extends BaseBuffer {
  private readonly batchSize =
    this.deps.config.buffers.bot.batchSize ?? DEFAULT_BATCH_SIZE;

  private readonly redisKey = 'bot-events-buffer';
  private readonly redis: Redis;
  constructor(deps: BufferDeps) {
    super(deps, {
      name: 'bot',
      onFlush: async () => {
        await this.processBuffer();
      },
    });
    this.redis = getRedisCache();
  }

  protected getRedisListKey(): string {
    return this.redisKey;
  }

  async add(event: IClickhouseBotEvent) {
    return this.timeAdd(async () => {
      try {
        await this.redis.rpush(this.redisKey, JSON.stringify(event));
      } catch (error) {
        this.logger.error({ err: error }, 'Failed to add bot event');
      }
    });
  }

  async processBuffer() {
    await this.drainBatches(this.batchSize, () => this.processBatch());
  }

  private async processBatch(): Promise<number> {
    const ch = this.resolveCh();
    // Raw passthrough: each Redis entry is already a JSONEachRow line.
    const { lines } = await this.commitBatch({
      batchSize: this.batchSize,
      chunkSize: this.batchSize,
      insert: (chunk) =>
        ch.insert({
          table: TABLE_NAMES.events_bots,
          values: this.jsonEachRowStream(chunk),
          format: 'JSONEachRow',
          clickhouse_settings: this.getClickhouseSettings(),
        }),
    });
    return lines.length;
  }
}
