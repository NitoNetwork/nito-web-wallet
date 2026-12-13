import { describe, expect, it } from 'vitest';

import { WALLET_LANGUAGES } from '../i18n';
import { MESSAGES } from '../i18nMessages';
import { parseNitoAmountToSats } from '../wallet/transparentSend';
import { formatNitoAmount } from './formatNito';

describe('NITO amount formatting', () => {
  it('formats integer satoshis exactly without floating point conversion', () => {
    expect(formatNitoAmount(123_456_789)).toBe('1,23456789');
    expect(formatNitoAmount(BigInt(123_456_789_000_000))).toBe('1\u202f234\u202f567,89');
    expect(formatNitoAmount(100_000_000, { minimumFractionDigits: 2 })).toBe('1,00');
  });

  it('matches the send form in every language without losing a satoshi', () => {
    const sats = BigInt('8123456723456789');
    for (const { code: language } of WALLET_LANGUAGES) {
      const separator = MESSAGES[language]['send.amountPlaceholder'][1];
      const input = formatNitoAmount(sats, { language, useGrouping: false });
      expect(input).toBe(`81234567${separator}23456789`);
      expect(formatNitoAmount(BigInt('91234567890123456789'), { language, useGrouping: false })).toBe(
        `912345678901${separator}23456789`,
      );
      expect(parseNitoAmountToSats(input)).toBe(sats);
      expect(parseNitoAmountToSats(formatNitoAmount(sats, { language }))).toBe(sats);
      expect(formatNitoAmount(BigInt(-1), { language })).toBe(`−0${separator}00000001`);
    }
  });
});
