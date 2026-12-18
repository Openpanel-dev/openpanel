/** Exit codes `child.ts` answers with; stdout carries the result or the error message. */
export const CHILD_EXIT_CODE = {
  ok: 0,
  expressionError: 3,
} as const;

export interface ChildInput {
  expression: string;
  payload: unknown;
  timeoutMs: number;
  maxDepth: number;
  maxOutputBytes: number;
}

// A type guard rather than zod: importing zod would add to every child's start.
export function isChildInput(value: unknown): value is ChildInput {
  return (
    typeof value === 'object' &&
    value !== null &&
    'expression' in value &&
    typeof value.expression === 'string' &&
    'payload' in value &&
    'timeoutMs' in value &&
    typeof value.timeoutMs === 'number' &&
    'maxDepth' in value &&
    typeof value.maxDepth === 'number' &&
    'maxOutputBytes' in value &&
    typeof value.maxOutputBytes === 'number'
  );
}
