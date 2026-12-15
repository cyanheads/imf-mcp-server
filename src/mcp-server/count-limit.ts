/**
 * @fileoverview The count inputs tools share: a whole number from 1 that is
 * reduced to a cap and disclosed, or, with `IMF_CLAMP_LIMITS=false`, rejected
 * above it.
 * @module mcp-server/count-limit
 */

import { type Context, z } from '@cyanheads/mcp-ts-core';
import { createCounter } from '@cyanheads/mcp-ts-core/utils';
import { areLimitsClamped } from '@/config/server-config.js';

const reducedCounts = createCounter(
  'imf.count_input.reduced',
  'Calls whose count input exceeded its cap and was reduced to it',
  '{calls}',
);

/**
 * A whole number from 1. By default it advertises no `maximum` and accepts any
 * larger whole number, which the handler then passes through
 * {@link applyCountCap}; `z.number().int()` would advertise and enforce the
 * safe-integer maximum instead. With `IMF_CLAMP_LIMITS=false` it advertises and
 * enforces `strictMaximum`. The mode is read once, when the tool is defined.
 */
export function countInput(strictMaximum: number) {
  if (!areLimitsClamped()) return z.number().int().min(1).max(strictMaximum);
  return z
    .number()
    .min(1)
    .check(({ value, issues }) => {
      if (Number.isInteger(value)) return;
      issues.push({ code: 'invalid_type', expected: 'int', input: value });
    })
    .meta({ type: 'integer' });
}

/**
 * The count a call applies: `requested`, or `cap` when it is larger, which logs
 * one line and increments one counter. The caller discloses the reduction.
 */
export function applyCountCap(
  requested: number,
  cap: number,
  input: string,
  ctx: Pick<Context, 'log'>,
): number {
  if (requested <= cap) return requested;
  ctx.log.info('Count input reduced to its cap', { input, requested, cap });
  reducedCounts.add(1, { 'imf.input': input });
  return cap;
}
