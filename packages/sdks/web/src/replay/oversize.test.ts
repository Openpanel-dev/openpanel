import { describe, expect, test } from 'bun:test';
import {
  fitOversizedEventPayload,
  PLACEHOLDER_IMAGE_DATA_URI,
  shrinkDataUris,
  trackBodyBytes,
} from './oversize';

const FULL_SNAPSHOT = 2;
const CHUNK_CAP_BYTES = 1_048_576;

function base64Of(length: number): string {
  return 'A'.repeat(length);
}

// Element nodes, as a snapshot serializes them: about a fifth quotes.
function quoteHeavyNodes(count: number): Record<string, string>[] {
  return Array.from({ length: count }, () => ({ 'data-a': 'x', class: 'y' }));
}

function snapshotJson(attributes: Record<string, string>): string {
  return JSON.stringify([
    {
      type: FULL_SNAPSHOT,
      timestamp: 1,
      data: { node: { type: 2, tagName: 'img', attributes } },
    },
  ]);
}

describe('shrinkDataUris', () => {
  test('replaces a large image data URI with the placeholder', () => {
    const json = snapshotJson({
      src: `data:image/png;base64,${base64Of(50_000)}`,
    });

    const parsed = JSON.parse(shrinkDataUris(json));

    expect(parsed[0].data.node.attributes.src).toBe(PLACEHOLDER_IMAGE_DATA_URI);
  });

  test('strips a large non-image data URI', () => {
    const json = snapshotJson({
      _cssText: `@font-face { src: url("data:font/woff2;base64,${base64Of(50_000)}"); }`,
    });

    const parsed = JSON.parse(shrinkDataUris(json));

    expect(parsed[0].data.node.attributes._cssText).toBe(
      '@font-face { src: url(""); }'
    );
  });

  test('keeps the JSON valid when the data URI sits inside an escaped CSS url("...")', () => {
    const json = snapshotJson({
      style: `background: url("data:image/jpeg;charset=utf-8;base64,${base64Of(50_000)}") no-repeat`,
    });

    const parsed = JSON.parse(shrinkDataUris(json));

    expect(parsed[0].data.node.attributes.style).toBe(
      `background: url("${PLACEHOLDER_IMAGE_DATA_URI}") no-repeat`
    );
  });

  test('strips a large data URI without a media type', () => {
    const json = snapshotJson({
      href: `data:;base64,${base64Of(50_000)}`,
    });

    const parsed = JSON.parse(shrinkDataUris(json));

    expect(parsed[0].data.node.attributes.href).toBe('');
  });

  test('leaves small data URIs alone', () => {
    const icon = `data:image/png;base64,${base64Of(200)}`;
    const json = snapshotJson({ src: icon });

    expect(shrinkDataUris(json)).toBe(json);
  });
});

describe('fitOversizedEventPayload', () => {
  test('shrinks an event over the chunk cap until it fits', () => {
    const json = snapshotJson({
      src: `data:image/png;base64,${base64Of(1_500_000)}`,
    });

    const fitted = fitOversizedEventPayload(json, CHUNK_CAP_BYTES);

    expect(fitted).not.toBeNull();
    expect((fitted ?? '').length).toBeLessThanOrEqual(CHUNK_CAP_BYTES);
    expect(JSON.parse(fitted ?? '')[0].type).toBe(FULL_SNAPSHOT);
  });

  test('gives up on an event that fits raw but not once escaped in the body', () => {
    const json = JSON.stringify([
      { type: FULL_SNAPSHOT, timestamp: 1, data: quoteHeavyNodes(30_000) },
    ]);

    expect(json.length).toBeLessThan(CHUNK_CAP_BYTES);
    expect(trackBodyBytes(json)).toBeGreaterThan(CHUNK_CAP_BYTES);
    expect(fitOversizedEventPayload(json, CHUNK_CAP_BYTES)).toBeNull();
  });

  test('gives up when the event is too large without any data URIs', () => {
    const json = snapshotJson({ title: 'x'.repeat(CHUNK_CAP_BYTES) });

    expect(fitOversizedEventPayload(json, CHUNK_CAP_BYTES)).toBeNull();
  });
});
