import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConcurrencyLimit } from '../concurrency-limit';
import { CHILD_EXIT_CODE, type ChildInput } from './protocol';

/** Evaluation budget inside the child; an honest expression takes a few ms. */
const EVALUATION_TIMEOUT_MS = 250;

/**
 * Nested evaluation frames allowed inside the child. Deep enough for any
 * payload shape, shallow enough to fail before the child's stack does.
 */
const MAX_EVALUATION_DEPTH = 500;

/**
 * When the parent SIGKILLs the child: the evaluation budget plus process
 * start. Catches what the in-child check cannot interrupt, such as one
 * catastrophic regular expression.
 */
const PROCESS_DEADLINE_MS = 2000;

/** Cap on the serialized output so an expression cannot balloon a webhook body. */
const MAX_OUTPUT_BYTES = 1_000_000;

/**
 * Address-space cap (RLIMIT_AS) for the child, Linux only. Bun aborts at
 * startup under some smaller caps, so change it only together with the tests,
 * which run under it on Linux.
 */
const MEMORY_LIMIT_KIB = 1024 * 1024;

/** Children alive at once per process, whatever the worker's concurrency. */
const MAX_CONCURRENT_CHILDREN = 3;

const limitChildren = createConcurrencyLimit(MAX_CONCURRENT_CHILDREN);

// `apps/start` typechecks this source without Bun's types, which declare `dir`.
const { dir: MODULE_DIR } = import.meta as ImportMeta & { dir: string };
const CHILD_PATH = join(MODULE_DIR, 'child.ts');

/**
 * `ulimit` applies to the shell and survives `exec`, so the cap is in place
 * before Bun starts. A raised oom_score_adj makes the kernel's OOM killer pick
 * the child over the worker if the container runs out regardless. `env -i`
 * drops what the shell itself exports, such as PWD.
 */
const LINUX_LIMIT_WRAPPER = `ulimit -v ${MEMORY_LIMIT_KIB} || exit 1; echo 1000 > /proc/self/oom_score_adj 2>/dev/null; exec env -i "$0" "$@"`;

export interface PayloadTemplateLimits {
  timeoutMs: number;
  maxDepth: number;
  deadlineMs: number;
  maxOutputBytes: number;
}

const DEFAULT_LIMITS: PayloadTemplateLimits = {
  timeoutMs: EVALUATION_TIMEOUT_MS,
  maxDepth: MAX_EVALUATION_DEPTH,
  deadlineMs: PROCESS_DEADLINE_MS,
  maxOutputBytes: MAX_OUTPUT_BYTES,
};

/** The expression failed or produced nothing usable; retrying cannot change that. */
export class PayloadTemplateError extends Error {
  override name = 'PayloadTemplateError';
}

function childCommand(childPath: string): [string, string[]] {
  const bunArgs = ['--no-env-file', childPath];
  if (process.platform !== 'linux') {
    return [process.execPath, bunArgs];
  }
  return ['/bin/sh', ['-c', LINUX_LIMIT_WRAPPER, process.execPath, ...bunArgs]];
}

/**
 * Runs `childPath` with an empty environment and a neutral cwd (no `.env`, no
 * bunfig preload), writes `input` to its stdin and resolves with its stdout.
 * Exported for tests, which point it at a probe instead of `child.ts`.
 */
export function runChild(
  input: ChildInput,
  limits: Pick<PayloadTemplateLimits, 'deadlineMs' | 'maxOutputBytes'>,
  childPath = CHILD_PATH
): Promise<string> {
  return limitChildren(() => spawnChild(input, limits, childPath));
}

function spawnChild(
  input: ChildInput,
  limits: Pick<PayloadTemplateLimits, 'deadlineMs' | 'maxOutputBytes'>,
  childPath: string
): Promise<string> {
  const [command, args] = childCommand(childPath);
  const child = spawn(command, args, {
    env: {},
    cwd: tmpdir(),
    stdio: ['pipe', 'pipe', 'ignore'],
  });

  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let outputBytes = 0;
    let failure: string | undefined;

    const kill = (reason: string) => {
      failure ??= reason;
      child.kill('SIGKILL');
    };
    const deadline = setTimeout(
      () => kill('The expression took too long to evaluate'),
      limits.deadlineMs
    );

    child.stdout.on('data', (chunk: Buffer) => {
      outputBytes += chunk.length;
      if (outputBytes > limits.maxOutputBytes) {
        kill('The payload is too large');
        return;
      }
      chunks.push(chunk);
    });
    // The child may die before it has read its input; the exit code reports that.
    child.stdin.on('error', () => undefined);
    child.on('error', (error) => kill(error.message));

    child.on('close', (exitCode, signal) => {
      clearTimeout(deadline);
      const output = Buffer.concat(chunks).toString('utf8');
      if (failure) {
        reject(new PayloadTemplateError(failure));
      } else if (exitCode === CHILD_EXIT_CODE.ok) {
        resolve(output);
      } else if (exitCode === CHILD_EXIT_CODE.expressionError) {
        reject(new PayloadTemplateError(output));
      } else {
        reject(
          new PayloadTemplateError(
            `The expression stopped unexpectedly (${signal ?? `exit ${exitCode}`}), likely by running out of memory`
          )
        );
      }
    });

    child.stdin.end(JSON.stringify(input));
  });
}

/**
 * Evaluates a JSONata expression against `payload` in a child process and
 * returns its result, or `undefined` when the expression yields nothing.
 */
export async function evaluatePayloadTemplate(
  expression: string,
  payload: unknown,
  limits: PayloadTemplateLimits = DEFAULT_LIMITS
): Promise<unknown> {
  const output = await runChild(
    {
      expression,
      payload,
      timeoutMs: limits.timeoutMs,
      maxDepth: limits.maxDepth,
      maxOutputBytes: limits.maxOutputBytes,
    },
    limits
  );
  if (output === '') {
    return undefined;
  }
  try {
    return JSON.parse(output);
  } catch {
    throw new PayloadTemplateError('The expression did not produce JSON');
  }
}
