import { describe, expect, it } from 'bun:test';
import { join } from 'node:path';
import { evaluatePayloadTemplate, runChild } from './evaluate';
import { validatePayloadTemplate } from './validate';

const IS_LINUX = process.platform === 'linux';

const TIGHT_LIMITS = {
  timeoutMs: 100,
  maxDepth: 500,
  deadlineMs: 2000,
  maxOutputBytes: 10_000,
};

const signupEvent = {
  name: 'sign_up',
  profileId: 'usr_1',
  sessionId: 'ses_1',
  createdAt: '2026-12-18T10:00:00.000Z',
  country: 'SE',
  city: 'Stockholm',
  device: 'desktop',
  os: 'macOS',
  browser: 'Chrome',
  path: '/signup',
  properties: { plan: 'pro', via: 'google', utm_source: 'newsletter' },
  profile: { firstName: 'Ada', lastName: 'Lovelace', email: 'ada@example.com' },
};

const FLATTEN_EXPRESSION = `{ "name": name ? name : "identify", "profileId": profileId, "timestamp": createdAt,
  "properties": $merge([properties, { "country": country, "city": city, "device": device,
  "os": os, "browser": browser, "path": path, "firstName": profile.firstName,
  "lastName": profile.lastName, "email": profile.email }]) }`;

const CHAT_MESSAGE_EXPRESSION = `( $p := properties;
  $parts := [ $p.via and $p.via != "own" ? "via " & $p.via, $p.from ? "from " & $p.from,
    $p.source ? $p.source : $p.utm_source, $join([city, country], ", "),
    $join([browser, os], " / ") ][$ != ""];
  { "chat_id": "123",
    "text": "New account (" & ($p.method ? $p.method : "email") & ")"
      & ($count($parts) > 0 ? " · " & $join($parts, " · ") : "")
      & (sessionId ? "\\nhttps://dashboard.openpanel.dev/x/y/sessions/" & sessionId : ""),
    "disable_web_page_preview": true } )`;

describe('payload template evaluation', () => {
  it('renames and flattens an event', async () => {
    expect(
      await evaluatePayloadTemplate(FLATTEN_EXPRESSION, signupEvent)
    ).toEqual({
      name: 'sign_up',
      profileId: 'usr_1',
      timestamp: '2026-12-18T10:00:00.000Z',
      properties: {
        plan: 'pro',
        via: 'google',
        utm_source: 'newsletter',
        country: 'SE',
        city: 'Stockholm',
        device: 'desktop',
        os: 'macOS',
        browser: 'Chrome',
        path: '/signup',
        firstName: 'Ada',
        lastName: 'Lovelace',
        email: 'ada@example.com',
      },
    });
  });

  it('falls back to "identify" when the event has no name', async () => {
    const { name: _name, ...unnamed } = signupEvent;
    expect(
      await evaluatePayloadTemplate(FLATTEN_EXPRESSION, unnamed)
    ).toMatchObject({ name: 'identify' });
  });

  it('builds a chat message from optional parts', async () => {
    expect(
      await evaluatePayloadTemplate(CHAT_MESSAGE_EXPRESSION, signupEvent)
    ).toEqual({
      chat_id: '123',
      text: 'New account (email) · via google · newsletter · Stockholm, SE · Chrome / macOS\nhttps://dashboard.openpanel.dev/x/y/sessions/ses_1',
      disable_web_page_preview: true,
    });
  });

  it('leaves out the parts a sparse event does not have', async () => {
    expect(
      await evaluatePayloadTemplate(CHAT_MESSAGE_EXPRESSION, {
        properties: { via: 'own', method: 'github' },
      })
    ).toEqual({
      chat_id: '123',
      text: 'New account (github)',
      disable_web_page_preview: true,
    });
  });

  it('returns undefined when the expression yields nothing', async () => {
    expect(
      await evaluatePayloadTemplate('missing', signupEvent)
    ).toBeUndefined();
  });

  it('reports an error the expression raises', async () => {
    await expect(
      evaluatePayloadTemplate('$error("no profile")', signupEvent)
    ).rejects.toThrow('no profile');
  });

  it('refuses $eval', async () => {
    await expect(
      evaluatePayloadTemplate('$eval("1 + 1")', signupEvent)
    ).rejects.toThrow('$eval is not available');
  });

  it('stops an expression that loops forever', async () => {
    const started = performance.now();
    await expect(
      evaluatePayloadTemplate(
        '($loop := function($x) { $loop($x) }; $loop(1))',
        signupEvent,
        TIGHT_LIMITS
      )
    ).rejects.toThrow('took too long');
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it('stops an expression that recurses too deeply', async () => {
    await expect(
      evaluatePayloadTemplate(
        '($deep := function($x) { 1 + $deep($x) }; $deep(1))',
        signupEvent,
        TIGHT_LIMITS
      )
    ).rejects.toThrow('too deeply');
  });

  it('kills a child that outlives its deadline', async () => {
    const started = performance.now();
    await expect(
      evaluatePayloadTemplate(
        // Exponential backtracking inside one native call the in-child check cannot interrupt.
        '$contains($pad("", 40, "a"), /(a+)+b/)',
        signupEvent,
        { ...TIGHT_LIMITS, timeoutMs: 10_000, deadlineMs: 300 }
      )
    ).rejects.toThrow('took too long');
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it('rejects output past the size cap', async () => {
    await expect(
      evaluatePayloadTemplate(
        '{ "padding": $pad("", 20000, "x") }',
        signupEvent,
        TIGHT_LIMITS
      )
    ).rejects.toThrow('too large');
  });

  it.if(IS_LINUX)(
    'fails an expression that allocates past the memory limit',
    async () => {
      await expect(
        evaluatePayloadTemplate(
          '$reduce([1..32], function($acc, $item) { $acc & $acc }, $pad("", 1024, "x"))',
          signupEvent
        )
      ).rejects.toThrow(/memory|too large/);
    }
  );

  it('starts the child with an empty environment', async () => {
    const output = await runChild(
      {
        expression: '',
        payload: null,
        timeoutMs: 0,
        maxDepth: 0,
        maxOutputBytes: 0,
      },
      { deadlineMs: 5000, maxOutputBytes: 100_000 },
      join(import.meta.dir, 'env-probe.fixture.ts')
    );
    const seen = JSON.parse(output) as { env: Record<string, string> };
    expect(process.env.DATABASE_URL).toBeDefined();
    expect(seen.env.DATABASE_URL).toBeUndefined();
    expect(Object.keys(seen.env)).toEqual([]);
  });
});

describe('payload template validation', () => {
  it('accepts a valid expression', () => {
    expect(validatePayloadTemplate(FLATTEN_EXPRESSION)).toEqual({
      valid: true,
    });
  });

  it('rejects a syntax error with its position', () => {
    expect(validatePayloadTemplate('{ "name": ')).toEqual({
      valid: false,
      error: 'Expected "}" before end of expression (at character 10)',
    });
  });
});
