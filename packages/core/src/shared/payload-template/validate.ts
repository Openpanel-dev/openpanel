import jsonata from 'jsonata';
import { describeExpressionError } from './errors';

/** Parses only; parsing a JSONata expression runs none of it. */
export function validatePayloadTemplate(
  expression: string
): { valid: true } | { valid: false; error: string } {
  try {
    jsonata(expression);
    return { valid: true };
  } catch (error) {
    return { valid: false, error: describeExpressionError(error) };
  }
}
