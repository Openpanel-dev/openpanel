import { describe, expect, test } from 'bun:test';
import { Elysia } from 'elysia';
import { z } from 'zod';
import { stubAppDeps } from '../../test/http-fixtures';
import { HttpError } from '../shared/errors';
import { errorHandler } from './errors';

const VISITOR_IP = '203.0.113.7';

function build() {
  const stub = stubAppDeps();
  const app = new Elysia()
    .use(errorHandler(stub.deps, { production: true }))
    .post('/track', ({ body }) => body, {
      body: z.object({ type: z.enum(['track', 'identify']) }),
    })
    .get('/boom', () => {
      throw new HttpError('boom', { status: 500 });
    })
    .delete(
      '/manage/projects/:id/profiles/:profileId',
      () => {
        throw new HttpError('boom', { status: 500 });
      },
      { params: z.object({ id: z.string(), profileId: z.string().max(40) }) }
    );
  return { app, ...stub };
}

const visitorHeaders = {
  'content-type': 'application/json',
  'openpanel-sdk-name': 'web',
  'x-forwarded-for': VISITOR_IP,
  forwarded: `for=${VISITOR_IP}`,
  'user-agent': 'SENTINEL_USER_AGENT',
  referer: 'https://shop.example/reset?token=SENTINEL_REFERER',
  cookie: 'session=SENTINEL_COOKIE',
};

describe('errorHandler logging', () => {
  test('a validation error logs where it failed, not the received value or visitor headers', async () => {
    const stub = build();

    const response = await stub.app.handle(
      new Request('http://localhost/track', {
        method: 'POST',
        headers: visitorHeaders,
        body: JSON.stringify({ type: 'SENTINEL_RECEIVED_VALUE' }),
      })
    );

    expect(response.status).toBe(400);
    expect(stub.logger.lines).toHaveLength(1);
    const logged = JSON.stringify(stub.logger.lines);
    for (const sentinel of [
      'SENTINEL_RECEIVED_VALUE',
      'SENTINEL_USER_AGENT',
      'SENTINEL_REFERER',
      'SENTINEL_COOKIE',
      VISITOR_IP,
    ]) {
      expect(logged).not.toContain(sentinel);
    }
    expect(stub.logger.lines[0]?.payload).toMatchObject({
      validation: { type: 'body', path: 'type' },
      req: {
        url: '/track',
        headers: {
          'content-type': 'application/json',
          'openpanel-sdk-name': 'web',
        },
      },
    });
  });

  test('a server error keeps the error but only allowlisted headers', async () => {
    const stub = build();

    await stub.app.handle(
      new Request('http://localhost/boom', { headers: visitorHeaders })
    );

    expect(stub.logger.lines).toHaveLength(1);
    const [line] = stub.logger.lines;
    expect(line?.level).toBe('error');
    expect((line?.payload as { err: unknown }).err).toBeInstanceOf(HttpError);
    expect(
      Object.keys((line?.payload as { req: { headers: object } }).req.headers)
    ).toEqual(['content-type', 'openpanel-sdk-name']);
  });

  test('hides a profile id in the path, for a failure and for an invalid id', async () => {
    const stub = build();
    const tooLong = `${'a'.repeat(40)}@example.test`;

    for (const profileId of ['ada@example.test', tooLong]) {
      await stub.app.handle(
        new Request(
          `http://localhost/manage/projects/p1/profiles/${profileId}`,
          { method: 'DELETE' }
        )
      );
    }

    expect(stub.logger.lines.map(({ level }) => level)).toEqual([
      'error',
      'warn',
    ]);
    expect(JSON.stringify(stub.logger.lines)).not.toContain('example.test');
  });
});
