import { describe, expect, it } from 'vitest';
import { orchardPreparation } from './orchardPreparation';

describe('Orchard batch preparation', () => {
  const signed = { status: 'signed' } as const;
  const ready = { status: 'ready' } as const;

  it('combines simultaneous proofs without counting either as a signature', () => {
    expect(orchardPreparation([signed, signed,
      { status: 'proving', proofPercent: 25 }, { status: 'proving', proofPercent: 75 },
    ])).toEqual({ active: [3, 4], percent: 75 });
  });

  it('keeps progress through verification and reserves completion for signed transactions', () => {
    const stages = [ready, { status: 'checkingNotes' },
      { status: 'proving', proofPercent: 50 }, { status: 'proving', proofPercent: 100 },
      { status: 'verifying' }, signed] as const;
    expect(stages.map(b => orchardPreparation([signed, b]).percent)).toEqual([50, 50, 75, 99, 99, 100]);
    expect(orchardPreparation([signed, signed]).active).toEqual([]);
  });

  it('handles an empty plan and out-of-order completion on retry', () => {
    expect(orchardPreparation([])).toEqual({ active: [], percent: 0 });
    expect(orchardPreparation([{ status: 'checkingNotes' }, signed, ready]))
      .toEqual({ active: [1], percent: 33 });
  });
});
