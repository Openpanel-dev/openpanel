import { describe, expect, it } from 'vitest';
import { fancyMinutes, formatCurrency } from './use-numer-formatter';

describe('fancyMinutes', () => {
  it('carries rounded-up seconds into the minute', () => {
    expect(fancyMinutes(239.854)).toBe('4m 0s');
    expect(fancyMinutes(59.6)).toBe('1m 0s');
  });

  it('keeps whole-second values as they were', () => {
    expect(fancyMinutes(4)).toBe('4s');
    expect(fancyMinutes(76)).toBe('1m 16s');
    expect(fancyMinutes(3 * 3600 + 120)).toBe('3h 2m');
  });

  it('switches to hours at exactly one hour', () => {
    expect(fancyMinutes(3599)).toBe('59m 59s');
    expect(fancyMinutes(3600)).toBe('1h 0m');
    expect(fancyMinutes(3659)).toBe('1h 0m');
    expect(fancyMinutes(3599.6)).toBe('1h 0m');
  });
});

describe('formatCurrency with a project currency', () => {
  const currency = formatCurrency('en-US');

  it('uses the narrow symbol', () => {
    expect(currency(161_251, { currency: 'IDR' })).toBe('Rp\u00a0161,251');
  });

  it('keeps the US dollar default', () => {
    expect(currency(29)).toBe('$29');
  });
});
