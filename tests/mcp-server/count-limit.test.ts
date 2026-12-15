/**
 * @fileoverview Tests for the shared count inputs (#92): what the schema
 * advertises and accepts with the clamp on and off, how it composes with the
 * blank-input wrapper, and that one reduction logs once and counts once.
 * @module tests/mcp-server/count-limit.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { blankAsUnsetNumber } from '@/mcp-server/optional-input.js';

const add = vi.hoisted(() => vi.fn());
vi.mock('@cyanheads/mcp-ts-core/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cyanheads/mcp-ts-core/utils')>()),
  createCounter: () => ({ add }),
}));

const { applyCountCap, countInput } = await import('@/mcp-server/count-limit.js');

beforeEach(() => {
  add.mockClear();
  vi.stubEnv('IMF_CLAMP_LIMITS', undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
});

const codeFor = (schema: z.ZodType, value: unknown) =>
  schema.safeParse(value).error?.issues[0]?.code;

describe('countInput', () => {
  it('advertises an integer from 1 with no maximum, and accepts any larger whole number', () => {
    const count = countInput(200);

    expect(z.toJSONSchema(count)).toEqual({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'integer',
      minimum: 1,
    });
    for (const value of [1, 200, 201, 2_147_483_648, Number.MAX_SAFE_INTEGER, 1e20]) {
      expect(count.parse(value)).toBe(value);
    }
  });

  it.each([
    [0, 'too_small'],
    [-1, 'too_small'],
    [1.5, 'invalid_type'],
    ['5', 'invalid_type'],
    [null, 'invalid_type'],
    [Number.POSITIVE_INFINITY, 'invalid_type'],
  ])('rejects %j as %s in both modes', (value, code) => {
    expect(codeFor(countInput(200), value)).toBe(code);
    vi.stubEnv('IMF_CLAMP_LIMITS', 'false');
    expect(codeFor(countInput(200), value)).toBe(code);
  });

  it('advertises and enforces the cap when IMF_CLAMP_LIMITS=false', () => {
    vi.stubEnv('IMF_CLAMP_LIMITS', 'false');
    const count = countInput(200);

    expect(z.toJSONSchema(count)).toMatchObject({ type: 'integer', minimum: 1, maximum: 200 });
    expect(count.parse(200)).toBe(200);
    expect(codeFor(count, 201)).toBe('too_big');
  });

  it('keeps clamping on a value that is not a boolean, which the full config parse reports', () => {
    vi.stubEnv('IMF_CLAMP_LIMITS', 'maybe');
    expect(countInput(200).parse(201)).toBe(201);
  });

  it('keeps its schema and default behind the blank-input wrapper', () => {
    const limit = blankAsUnsetNumber(countInput(200).default(50));

    expect(z.toJSONSchema(limit)).toMatchObject({ type: 'integer', minimum: 1, default: 50 });
    expect(z.toJSONSchema(limit)).not.toHaveProperty('maximum');
    expect(limit.parse(' ')).toBe(50);
    expect(limit.parse('1000')).toBe(1_000);
  });
});

describe('applyCountCap', () => {
  it('passes a count through up to the cap, without logging or counting', () => {
    const info = vi.fn();
    const ctx = { log: { info } } as never;

    expect(applyCountCap(1, 200, 'limit', ctx)).toBe(1);
    expect(applyCountCap(200, 200, 'limit', ctx)).toBe(200);
    expect(info).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
  });

  it('reduces a larger count to the cap, with one log line and one counter increment', () => {
    const info = vi.fn();

    expect(applyCountCap(201, 200, 'limit', { log: { info } } as never)).toBe(200);
    expect(info.mock.calls).toEqual([
      ['Count input reduced to its cap', { input: 'limit', requested: 201, cap: 200 }],
    ]);
    expect(add.mock.calls).toEqual([[1, { 'imf.input': 'limit' }]]);
  });
});
