import type { LanguageCode } from '../i18n';

const decimalSeparators = new Map<LanguageCode, string>();

function decimalSeparator(language: LanguageCode): string {
  let separator = decimalSeparators.get(language);
  if (!separator) {
    separator = new Intl.NumberFormat(language).formatToParts(1.1)
      .find((part) => part.type === 'decimal')!.value;
    decimalSeparators.set(language, separator);
  }
  return separator;
}

// Use spaces for digit groups so copied amounts remain unambiguous in the send form.
const groupDigits = (digits: string) => {
  const groups: string[] = [];
  for (let end = digits.length; end > 0; end -= 3) {
    groups.unshift(digits.slice(Math.max(0, end - 3), end));
  }
  return groups.join('\u202f');
};

const BIGINT_ZERO = BigInt(0);
const SATOSHIS_PER_NITO = BigInt(100_000_000);

export const formatNitoAmount = (
  satoshis: number | bigint,
  {
    language = 'fr',
    useGrouping = true,
    minimumFractionDigits = 0,
    maximumFractionDigits = 8,
  }: {
    language?: LanguageCode;
    useGrouping?: boolean;
    minimumFractionDigits?: number;
    maximumFractionDigits?: number;
  } = {},
) => {
  if (
    minimumFractionDigits < 0 ||
    maximumFractionDigits > 8 ||
    minimumFractionDigits > maximumFractionDigits
  ) {
    throw new Error('Invalid NITO fraction digit range.');
  }
  const normalized =
    typeof satoshis === 'bigint' ? satoshis : BigInt(Math.trunc(satoshis));
  const negative = normalized < BIGINT_ZERO;
  const absolute = negative ? -normalized : normalized;
  const digits = (absolute / SATOSHIS_PER_NITO).toString();
  const whole = useGrouping ? groupDigits(digits) : digits;
  const allFraction = (absolute % SATOSHIS_PER_NITO).toString().padStart(8, '0');
  let fraction = allFraction.slice(0, maximumFractionDigits);
  while (fraction.length > minimumFractionDigits && fraction.endsWith('0')) {
    fraction = fraction.slice(0, -1);
  }
  return `${negative ? '−' : ''}${whole}${fraction ? `${decimalSeparator(language)}${fraction}` : ''}`;
};
