// Entry point of the child process `evaluate.ts` spawns per evaluation. It reads
// a `ChildInput` as JSON from stdin and answers through its exit code: the
// parent treats any other exit (a signal, an abort on allocation failure) as a
// crash.
import jsonata from 'jsonata';
import { describeExpressionError } from './errors';
import { CHILD_EXIT_CODE, type ChildInput, isChildInput } from './protocol';

// jsonata looks these hooks up around every node it evaluates.
const EVALUATE_ENTRY = Symbol.for('jsonata.__evaluate_entry');
const EVALUATE_EXIT = Symbol.for('jsonata.__evaluate_exit');

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString('utf8');
}

function finish(exitCode: number, output: string): void {
  process.stdout.write(output, () => process.exit(exitCode));
}

function parseInput(json: string): ChildInput {
  const input: unknown = JSON.parse(json);
  if (!isChildInput(input)) {
    throw new Error('Malformed input');
  }
  return input;
}

function compile(input: ChildInput): jsonata.Expression {
  const expression = jsonata(input.expression);
  // `assign` binds on the expression's own frame, which shadows the built-in.
  expression.assign('eval', () => {
    throw new Error('$eval is not available in webhook payloads');
  });

  const startedAt = performance.now();
  let depth = 0;
  // `assign` takes a string in the typings; jsonata keys its hooks by symbol.
  expression.assign(EVALUATE_ENTRY as unknown as string, () => {
    depth++;
    if (depth > input.maxDepth) {
      throw new Error('The expression nests or recurses too deeply');
    }
    if (performance.now() - startedAt > input.timeoutMs) {
      throw new Error('The expression took too long to evaluate');
    }
  });
  expression.assign(EVALUATE_EXIT as unknown as string, () => {
    depth--;
  });
  return expression;
}

async function run(input: ChildInput): Promise<void> {
  const result: unknown = await compile(input).evaluate(input.payload);
  const resultJson = JSON.stringify(result);

  if (resultJson === undefined) {
    finish(CHILD_EXIT_CODE.ok, '');
    return;
  }
  if (Buffer.byteLength(resultJson, 'utf8') > input.maxOutputBytes) {
    finish(CHILD_EXIT_CODE.expressionError, 'The payload is too large');
    return;
  }
  finish(CHILD_EXIT_CODE.ok, resultJson);
}

try {
  await run(parseInput(await readStdin()));
} catch (error) {
  finish(CHILD_EXIT_CODE.expressionError, describeExpressionError(error));
}
