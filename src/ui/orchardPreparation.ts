import type { OrchardWave } from '../wallet/orchardConsolidation';

// Equal weight per transaction. Only a verified signature completes its share.
export function orchardPreparation(batches: OrchardWave['batches']) {
  const active: number[] = [];
  let completed = 0;
  for (const [index, batch] of batches.entries()) {
    if (batch.status === 'signed' || batch.txid) {
      completed += 100;
    } else if (batch.status === 'checkingNotes' || batch.status === 'proving' || batch.status === 'verifying') {
      active.push(index + 1);
      if (batch.status === 'verifying') completed += 99;
      else if (batch.status === 'proving') completed += Math.min(99, batch.proofPercent ?? 0);
    }
  }
  return { active, percent: batches.length ? Math.floor(completed / batches.length) : 0 };
}
