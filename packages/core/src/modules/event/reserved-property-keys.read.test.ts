// Rows stored before reserved keys were dropped at ingest must still read
// back as objects superjson can serialize.

import { afterAll, expect, mock, test } from 'bun:test';
import type { IClickhouseAiEvent } from '../ai/src/row';
import type { IClickhouseEvent } from './event.service';

// JSON.parse, as a ClickHouse row arrives, so `__proto__` is an own key.
const STORED_PROPERTIES = JSON.parse(
  '{"kept":"x","constructor":"x","prototype":"x","__proto__":"x","constructor.prototype.x":"y","a.__proto__.x":"y"}'
);

const realChQuery = { ...(await import('../../ch-query')) };
mock.module('../../ch-query', () => ({
  ...realChQuery,
  chQuery: async () => [
    {
      project_id: 'project-1',
      id: 'group-1',
      type: 'company',
      name: 'Group',
      properties: STORED_PROPERTIES,
      created_at: '2026-12-21 16:36:00',
      version: '1',
    },
  ],
}));
const { getGroupById } = await import('../group/group.service');
const { transformEvent } = await import('./event.service');
const { transformAiEvent } = await import('../ai/ai.service');

afterAll(() => {
  mock.module('../../ch-query', () => realChQuery);
});

test('an event row drops reserved property keys', () => {
  const event = transformEvent({
    id: 'event-1',
    country: 'SE',
    created_at: '2026-12-21 16:36:00',
    properties: STORED_PROPERTIES,
  } as unknown as IClickhouseEvent);

  expect(event.properties).toEqual({ kept: 'x' });
});

test('a group row drops reserved property keys', async () => {
  const group = await getGroupById({} as never, 'group-1', 'project-1');

  expect(group?.properties).toEqual({ kept: 'x' });
});

test('an AI event drops reserved keys from its properties and returns such content as its text', () => {
  const event = transformAiEvent({
    created_at: '2026-12-21 16:36:00',
    properties: STORED_PROPERTIES,
    input: '[{"role":"user","content":"hi","constructor":{"prototype":"x"}}]',
    output: '[{"role":"assistant","content":"hello"}]',
    tools: '',
    error: '',
    model_parameters: '',
  } as unknown as IClickhouseAiEvent);

  expect(event.properties).toEqual({ kept: 'x' });
  expect(event.input).toBe(
    '[{"role":"user","content":"hi","constructor":{"prototype":"x"}}]'
  );
  expect(event.output).toEqual([{ role: 'assistant', content: 'hello' }]);
});
