/**
 * @fileoverview Financial Data report columns, with amounts in whole SDRs.
 * @module services/imf-finance/arrangement
 */

import { z } from '@cyanheads/mcp-ts-core';

const terms = z.object({
  facility: z.string().describe('Facility named by the IMF.'),
  arrangement_date: z.iso.date().describe('Arrangement or approval date.'),
  expiration_date: z.iso.date().describe('Reported expiration or final disbursement date.'),
  amount_agreed_sdr: z.int().describe('Amount agreed in SDRs.'),
});

const drawn = z.int().describe('Amount drawn in SDRs.');
const undrawn = z.int().describe('Undrawn balance in SDRs.');
const outstanding = z.int().describe('Amount outstanding on this entry in SDRs.');
const history = terms.extend({ amount_drawn_sdr: drawn, amount_outstanding_sdr: outstanding });
const member = z.string().describe('IMF member name.');

/** The active report repeats member balances, whereas history reports per-entry balances. */
export const arrangement = z
  .union([
    terms
      .extend({
        member,
        account: z.string().describe('Account or trust covering the outstanding credit.'),
        undrawn_balance_sdr: undrawn,
        member_credit_outstanding_sdr: z
          .int()
          .describe(
            'Total outstanding credit in SDRs for this member and account across all commitments.',
          ),
        supplements: z
          .array(
            terms
              .extend({ undrawn_balance_sdr: undrawn, amount_outstanding_sdr: outstanding })
              .describe('Active supplementary facility.'),
          )
          .optional()
          .describe('Associated “of which” entries, excluded from the count.'),
      })
      .describe('Active commitment with member credit for the account.'),
    history
      .extend({
        member,
        supplements: z
          .array(history.describe('Historical supplementary facility.'))
          .optional()
          .describe('Associated “of which” entries, excluded from the count.'),
      })
      .describe('Member history with arrangement-specific balances.'),
  ])
  .describe('An active commitment or a member history entry.');
