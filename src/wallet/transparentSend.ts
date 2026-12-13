import * as btc from '@scure/btc-signer';

import { privateParentProof } from './legacyPrevout';
import type { HdSigner, SingleKeySigner, ShieldRequest, ShieldEnvelope } from '../crypto/workerProtocol';
import { decodeOrchardAddress, isOrchardRecipient } from '../crypto/orchardAddress';
import { assembleShieldTransaction, shieldTransactionSize } from './shieldTransaction';
import { MAX_STANDARD_TX_WEIGHT, scriptPubKeyForNitoAddress } from '../network/electrum';
import { NITO_NETWORKS, orchardWalletActive, type NitoNetwork } from '../network/nitoNetworks';
import { isTransparentUtxoSpendable } from './coinbaseMaturity';
import type {
  ScannedAddress,
  TransparentWalletSnapshot,
} from './transparentScan';

export const DEFAULT_FEE_PER_VBYTE = BigInt(2);
export const RBF_NETWORK_FEE_MARGIN_PERCENT = BigInt(20);

export const addRbfNetworkFeeMargin = (feePerVbyte: bigint) => {
  validateFeeRate(feePerVbyte);
  return (
    feePerVbyte * (BigInt(100) + RBF_NETWORK_FEE_MARGIN_PERCENT) +
    BigInt(99)
  ) / BigInt(100);
};
export const DUST_LIMIT_SATS = BigInt(546);
export const MAX_SEND_RECIPIENTS = 20;
export const RBF_SEQUENCE = 0xffff_fffd;
const MAX_FEE_PER_VBYTE = BigInt(10_000);
const RBF_MINIMUM_ABSOLUTE_INCREASE_PER_VBYTE = BigInt(1);

export type TransparentSendErrorCode =
  | 'invalid-amount-format'
  | 'amount-not-positive'
  | 'amount-below-dust'
  | 'invalid-fee-rate'
  | 'signing-material-unavailable'
  | 'legacy-signing-data-unavailable'
  | 'no-spendable-utxo'
  | 'change-address-unavailable'
  | 'change-address-not-owned'
  | 'recipient-required'
  | 'too-many-recipients'
  | 'recipient-address-required'
  | 'recipient-address-invalid'
  | 'recipient-output-dust'
  | 'max-recipient-unavailable'
  | 'insufficient-funds'
  | 'selected-input-unresolved'
  | 'signed-transaction-mismatch'
  | 'signature-invalid'
  | 'transaction-too-large'
  | 'rbf-unavailable'
  | 'rbf-original-mismatch'
  | 'rbf-transaction-confirmed'
  | 'rbf-insufficient-funds'
  | 'rbf-replacement-fee'
  | 'consolidation-not-enough-utxos'
  | 'consolidation-unavailable'
  | 'consolidation-too-large';

export class TransparentSendError extends Error {
  readonly code: TransparentSendErrorCode;
  readonly detail?: unknown;

  constructor(code: TransparentSendErrorCode, detail?: unknown) {
    super(code);
    this.name = 'TransparentSendError';
    this.code = code;
    this.detail = detail;
  }
}

export const assertTransparentSendFitsAvailable = (
  fitsAvailable: boolean,
): void => {
  if (!fitsAvailable) throw new TransparentSendError('insufficient-funds');
};

export type TransparentSendOutput = {
  address: string;
  amountSats: bigint;
};

export type MaxTransparentSendAmount = {
  amountSats: bigint;
  feeSats: number;
  inputCount: number;
  outputCount: number;
  changeUsed: boolean;
};

export type TransparentSendEstimate = Omit<
  MaxTransparentSendAmount,
  'amountSats'
> & {
  amountSats: bigint;
  totalSats: bigint;
  fitsAvailable: boolean;
};

export type PreparedTransparentTx = {
  shield?: ShieldEnvelope & { transparentHex: string };
  txid: string;
  hex: string;
  feeSats: number;
  inputCount: number;
  outputCount: number;
  changeUsed: boolean;
  walletInputs: {
    txid: string;
    vout: number;
    valueSats: number;
    address: string;
  }[];
  walletOutputs: {
    vout: number;
    valueSats: number;
    address: string;
  }[];
};

export type PreparedTransparentSend = PreparedTransparentTx & {
  recipients: TransparentSendOutput[];
};

export type TransparentRbfCancellationQuote = {
  replacesTxid: string;
  returnAddress: string;
  originalFeeSats: number;
  feeSats: number;
  outputSats: number;
  estimatedVbytes: number;
  feePerVbyte: bigint;
};

export type PreparedTransparentRbfCancellation = PreparedTransparentTx & {
  replacesTxid: string;
};

export type TransparentConsolidationPlan = {
  transactions: Array<{
    outpoints: Array<{ txid: string; vout: number }>;
    outputs: TransparentSendOutput[];
    feeSats: number;
    inputCount: number;
    outputCount: number;
  }>;
  inputCount: number;
  outputCount: number;
  totalFeeSats: number;
};

export type PreparedTransparentConsolidation = {
  transactions: PreparedTransparentTx[];
  inputCount: number;
  outputCount: number;
  totalFeeSats: number;
};

export type TransparentPsbtSigner = (
  sessionId: string,
  psbtBase64: string,
  signers: HdSigner[] | SingleKeySigner[],
  shield?: ShieldRequest,
) => Promise<{ psbtBase64: string; shield?: ShieldEnvelope }>;

export const parseNitoAmountToSats = (
  amount: string,
  { minimumSats = DUST_LIMIT_SATS }: { minimumSats?: bigint } = {},
) => {
  const normalized = amount
    .trim()
    .replace(/[\s\u00a0\u202f']/gu, '')
    .replace(',', '.');
  if (normalized.length > 32 || !/^\d+(\.\d{1,8})?$/u.test(normalized)) {
    throw new TransparentSendError('invalid-amount-format');
  }

  const [whole = '0', fraction = ''] = normalized.split('.');
  const sats =
    BigInt(whole) * BigInt(100_000_000) + BigInt(fraction.padEnd(8, '0'));
  if (sats > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new TransparentSendError('invalid-amount-format');
  }
  if (sats <= 0) throw new TransparentSendError('amount-not-positive');
  if (sats < minimumSats)
    throw new TransparentSendError('amount-below-dust');
  return sats;
};

const validateFeeRate = (feePerVbyte: bigint) => {
  if (feePerVbyte < BigInt(1) || feePerVbyte > MAX_FEE_PER_VBYTE) {
    throw new TransparentSendError('invalid-fee-rate');
  }
};

const bytesToHex = (value: Uint8Array) =>
  Array.from(value, (byte) => byte.toString(16).padStart(2, '0')).join('');
const hexToBytes = (value: string) =>
  Uint8Array.from(value.match(/.{1,2}/gu) ?? [], (byte) =>
    Number.parseInt(byte, 16),
  );
const bytesToBase64 = (value: Uint8Array) =>
  btoa(String.fromCodePoint(...value));
const base64ToBytes = (value: string) =>
  Uint8Array.from(atob(value), (character) => character.codePointAt(0) ?? 0);

const cloneInput = (input: Record<string, unknown>) => ({
  ...input,
  witnessUtxo:
    input.witnessUtxo && typeof input.witnessUtxo === 'object'
      ? { ...(input.witnessUtxo as Record<string, unknown>) }
      : input.witnessUtxo,
});

const signerFor = (
  owner: ScannedAddress,
  txid: string,
  vout: number,
): HdSigner | SingleKeySigner =>
  owner.ownerKind === 'hd'
    ? { txid, vout, path: owner.path, scriptType: owner.scriptType }
    : {
        txid,
        vout,
        scriptType: owner.scriptType,
        publicKeyCompressed: owner.publicKeyCompressed,
      };

type PreparedSpendableInput = {
  input: Record<string, unknown>;
  signer: HdSigner | SingleKeySigner;
  valueSats: number;
  address: string;
};

const validateOwnerMaterial = (owner: ScannedAddress, network?: NitoNetwork) => {
  let expectedScript: Uint8Array;
  try {
    expectedScript = scriptPubKeyForNitoAddress(owner.address, network);
  } catch (caught) {
    throw new TransparentSendError('signing-material-unavailable', caught);
  }
  if (bytesToHex(expectedScript) !== owner.scriptHex.toLowerCase()) {
    throw new TransparentSendError(
      'signing-material-unavailable',
      new Error(`Stored script mismatch for ${owner.address}.`),
    );
  }
};

const prepareSpendableInputs = (snapshot: TransparentWalletSnapshot) => {
  const owners = new Map(
    snapshot.addresses.map((address) => [address.address, address]),
  );
  const spendable: PreparedSpendableInput[] = [];

  for (const utxo of snapshot.utxos.filter(isTransparentUtxoSpendable)) {
    const owner = owners.get(utxo.address);
    if (!owner) {
      throw new TransparentSendError(
        'signing-material-unavailable',
        new Error(`No owner for ${utxo.txid}:${utxo.vout}.`),
      );
    }
    validateOwnerMaterial(owner, snapshot.network);
    const script = hexToBytes(owner.scriptHex);
    const input: Record<string, unknown> = {
      address: owner.address,
      script,
      txid: utxo.txid,
      index: utxo.vout,
      sequence: RBF_SEQUENCE,
      ...(owner.redeemScriptHex
        ? { redeemScript: hexToBytes(owner.redeemScriptHex) }
        : {}),
      ...(owner.tapInternalKeyHex
        ? { tapInternalKey: hexToBytes(owner.tapInternalKeyHex) }
        : {}),
    };
    const signer = signerFor(owner, utxo.txid, utxo.vout);
    if (owner.scriptType === 'p2pkh') {
      if (!utxo.rawTx) {
        throw new TransparentSendError('legacy-signing-data-unavailable');
      }
      try {
        const proof = privateParentProof(utxo.rawTx, utxo.txid, utxo.vout, BigInt(utxo.valueSats), owner.scriptHex);
        if (proof) {
          signer.privateParent = proof;
          input.witnessUtxo = { script, amount: BigInt(utxo.valueSats) };
        } else {
          input.nonWitnessUtxo = utxo.rawTx;
        }
      } catch (cause) {
        throw new TransparentSendError('legacy-signing-data-unavailable', cause);
      }
    } else {
      input.witnessUtxo = { script, amount: BigInt(utxo.valueSats) };
    }
    spendable.push({
      input,
      signer,
      valueSats: utxo.valueSats,
      address: utxo.address,
    });
  }

  if (spendable.length === 0)
    throw new TransparentSendError('no-spendable-utxo');
  return {
    spendable,
    totalSats: spendable.reduce(
      (total, candidate) => total + BigInt(candidate.valueSats),
      BigInt(0),
    ),
  };
};

const resolveChangeAddress = (
  snapshot: TransparentWalletSnapshot,
  changeAddress?: string,
) => {
  const normalized = changeAddress?.trim();
  if (normalized) {
    const owner = snapshot.addresses.find(
      (address) => address.address === normalized,
    );
    if (!owner) throw new TransparentSendError('change-address-not-owned');
    if (snapshot.sourceKind !== 'single-private-key') {
      if (owner.ownerKind !== 'hd' || owner.branch !== 'internal') {
        throw new TransparentSendError('change-address-not-owned');
      }
    }
    validateOwnerMaterial(owner, snapshot.network);
    return normalized;
  }
  if (snapshot.sourceKind !== 'single-private-key') {
    throw new TransparentSendError('change-address-unavailable');
  }
  const fallback =
    snapshot.addresses.find((address) => address.scriptType === 'p2wpkh') ??
    snapshot.addresses[0];
  if (!fallback) throw new TransparentSendError('change-address-unavailable');
  validateOwnerMaterial(fallback, snapshot.network);
  return fallback.address;
};

function validateRecipient(address: string, network: NitoNetwork = 'mainnet', orchardHeight?: number) {
  if (isOrchardRecipient(address, network)) {
    if (!orchardWalletActive(network, orchardHeight)) throw new TransparentSendError('recipient-address-invalid');
    decodeOrchardAddress(address, network);
  } else scriptPubKeyForNitoAddress(address, network);
}

const normalizeSendOutputs = (outputs: readonly TransparentSendOutput[], network?: NitoNetwork, orchardHeight?: number) => {
  if (outputs.length === 0)
    throw new TransparentSendError('recipient-required');
  if (outputs.length > MAX_SEND_RECIPIENTS) {
    throw new TransparentSendError('too-many-recipients');
  }
  return outputs.map((output) => {
    const address = output.address.trim();
    if (!address) throw new TransparentSendError('recipient-address-required');
    try {
      validateRecipient(address, network, orchardHeight);
    } catch (caught) {
      throw new TransparentSendError('recipient-address-invalid', caught);
    }
    if (output.amountSats < DUST_LIMIT_SATS) {
      throw new TransparentSendError('recipient-output-dust');
    }
    return { address, amountSats: output.amountSats };
  });
};

function selectShieldSpend(
  spendable: PreparedSpendableInput[],
  outputs: { address: string; amount: bigint }[],
  privateCount: number,
  feeRate: bigint,
  changeAddress: string,
  network: NitoNetwork,
) {
  validateFeeRate(feeRate);
  const target = outputs.reduce((sum, output) => sum + output.amount, BigInt(0));
  const publicOutputs = outputs.filter(output => !isOrchardRecipient(output.address, network));
  const actions = Math.max(2, privateCount);
  let vbytes = 12 + publicOutputs.reduce((size, output) => size + 9 + scriptPubKeyForNitoAddress(output.address, network).length, 0);
  const changeSize = 9 + scriptPubKeyForNitoAddress(changeAddress, network).length;
  const inputs: PreparedSpendableInput['input'][] = [];
  let inputValue = BigInt(0);
  const ordered = [...spendable].sort((a, b) =>
    b.valueSats - a.valueSats || a.signer.txid.localeCompare(b.signer.txid) || a.signer.vout - b.signer.vout,
  );
  for (const source of ordered) {
    inputs.push(source.input);
    inputValue += BigInt(source.valueSats);
    const uncompressed = source.signer.scriptType === 'p2pkh' &&
      'publicKeyCompressed' in source.signer && !source.signer.publicKeyCompressed;
    vbytes += RBF_INPUT_VBYTES[source.signer.scriptType] + (uncompressed ? 33 : 1);
    if (inputs.length === 253) vbytes += 2;
    const surplus = inputValue - target;
    if (surplus < BigInt(shieldTransactionSize(actions, vbytes)) * feeRate) continue;
    const changeAmount = surplus - BigInt(shieldTransactionSize(actions, vbytes + changeSize)) * feeRate;
    const change = changeAmount >= DUST_LIMIT_SATS;
    const selectedOutputs = change ? [...publicOutputs, { address: changeAddress, amount: changeAmount }] : publicOutputs;
    const tx = new btc.Transaction();
    for (const input of inputs) tx.addInput(cloneInput(input) as Parameters<typeof tx.addInput>[0]);
    for (const output of selectedOutputs) tx.addOutputAddress(output.address, output.amount, NITO_NETWORKS[network].address);
    return { tx, fee: change ? surplus - changeAmount : surplus, inputs, outputs: selectedOutputs, change, outputCount: outputs.length + Number(change) };
  }
}

const selectSpend = ({
  spendable,
  outputs,
  feePerVbyte,
  changeAddress,
  optimizeSelection = true,
  network = 'mainnet',
}: {
  spendable: PreparedSpendableInput[];
  outputs: { address: string; amount: bigint }[];
  feePerVbyte: bigint;
  changeAddress: string;
  optimizeSelection?: boolean;
  network?: NitoNetwork;
}) => {
  const privateOutputs = outputs.filter(output => isOrchardRecipient(output.address, network));
  if (privateOutputs.length) {
    return selectShieldSpend(spendable, outputs, privateOutputs.length, feePerVbyte, changeAddress, network);
  }
  validateFeeRate(feePerVbyte);
  // Stable ordering makes preview/signing independent of Electrum response order.
  const ordered = optimizeSelection
    ? [...spendable].sort((left, right) => {
        const a = left.signer.txid.toLowerCase();
        const b = right.signer.txid.toLowerCase();
        return (
          (a < b ? -1 : a > b ? 1 : 0) || left.signer.vout - right.signer.vout
        );
      })
    : spendable;
  const inputs = ordered.map(({ input }) => cloneInput(input)) as Parameters<
    typeof btc.selectUTXO
  >[0];
  const options = {
    changeAddress,
    feePerByte: feePerVbyte,
    bip69: true,
    createTx: false,
    allowLegacyWitnessUtxo: ordered.some(({ signer }) => signer.privateParent !== undefined),
    network: NITO_NETWORKS[network].address,
  };
  const select = (
    candidates: typeof inputs,
    strategy: 'default' | 'accumBiggest',
  ) => {
    const selection = btc.selectUTXO(candidates, outputs, strategy, options);
    if (!selection) return undefined;
    const { fee } = selection;
    if (fee === undefined) throw new TransparentSendError('insufficient-funds');
    return { ...selection, fee };
  };
  let best = select(inputs, 'default');
  if (!best) return undefined;

  if (optimizeSelection && inputs.length > 1) {
    const candidates = [best];
    const totalInput = (selection: NonNullable<typeof best>) =>
      selection.fee +
      selection.outputs.reduce((sum, output) => sum + output.amount, BigInt(0));
    const consider = (candidate: typeof best) => {
      if (!candidate || !best) return;
      candidates.push(candidate);
      // Compare the actual estimated miner fee, including any discarded dust.
      if (
        candidate.fee < best.fee ||
        (candidate.fee === best.fee &&
          (candidate.inputs.length < best.inputs.length ||
            (candidate.inputs.length === best.inputs.length &&
              totalInput(candidate) < totalInput(best))))
      ) {
        best = candidate;
      }
    };
    // An exact-match attempt can accumulate many inputs. Compare the ordinary
    // funding fallback too; fewer inputs may cost less despite creating change.
    consider(select(inputs, 'accumBiggest'));
    const target = outputs.reduce(
      (sum, output) => sum + output.amount,
      BigInt(0),
    );
    for (let index = 0; index < ordered.length; index += 1) {
      if (BigInt(ordered[index]!.valueSats) <= target) continue;
      consider(select([inputs[index]!], 'default'));
    }

    // Anchor the budget to the cheapest complete quote, never to an intermediate
    // winner: at most 25% extra, capped at 1,000 nitoshis (0.00001 NITO).
    const relativeMargin = best.fee / BigInt(4);
    const maximumFee =
      best.fee +
      (relativeMargin < BigInt(1_000) ? relativeMargin : BigInt(1_000));
    const maximumInputs = best.inputs.length;
    const maximumValue = totalInput(best);
    for (const candidate of candidates) {
      // A fee premium must not add inputs or mobilize more funds. Among eligible
      // quotes, prefer fewer inputs, then the smallest sufficient input total.
      if (
        candidate.fee > maximumFee ||
        candidate.inputs.length > maximumInputs ||
        totalInput(candidate) > maximumValue
      )
        continue;
      if (
        candidate.inputs.length < best.inputs.length ||
        (candidate.inputs.length === best.inputs.length &&
          (totalInput(candidate) < totalInput(best) ||
            (totalInput(candidate) === totalInput(best) &&
              candidate.fee < best.fee)))
      )
        best = candidate;
    }
  }

  // Build only the winning unsigned template. No keys, network requests or
  // additional HD address reservations are needed to compare candidates.
  const tx = new btc.Transaction();
  for (const input of best.inputs) tx.addInput(input);
  for (const output of best.outputs) {
    if ('address' in output)
      tx.addOutputAddress(output.address, output.amount, options.network);
    else tx.addOutput(output);
  }
  return { ...best, tx, fee: tx.fee || best.fee, outputCount: best.outputs.length };
};

type CalculateMaxTransparentSendAmountArgs = {
  orchardHeight?: number;
  snapshot: TransparentWalletSnapshot;
  feePerVbyte?: bigint;
  changeAddress?: string;
} & (
  | { toAddress: string; outputs?: never; targetIndex?: never }
  | { toAddress?: never; outputs: TransparentSendOutput[]; targetIndex: number }
);

export const calculateMaxTransparentSendAmount = async (
  args: CalculateMaxTransparentSendAmountArgs,
): Promise<MaxTransparentSendAmount> => {
  const { snapshot, feePerVbyte = DEFAULT_FEE_PER_VBYTE, changeAddress } = args;
  validateFeeRate(feePerVbyte);
  const { spendable, totalSats } = prepareSpendableInputs(snapshot);
  const resolvedChangeAddress = resolveChangeAddress(snapshot, changeAddress);
  const multiOutputs = args.outputs;
  const targetIndex = multiOutputs ? args.targetIndex : 0;
  const candidateOutputs = multiOutputs
    ? multiOutputs.map((output) => ({
        ...output,
        address: output.address.trim(),
      }))
    : [{ address: args.toAddress.trim(), amountSats: BigInt(0) }];
  if (
    targetIndex < 0 ||
    targetIndex >= candidateOutputs.length ||
    !candidateOutputs[targetIndex]?.address
  ) {
    throw new TransparentSendError('max-recipient-unavailable');
  }
  try {
    validateRecipient(candidateOutputs[targetIndex]!.address, snapshot.network, args.orchardHeight);
  } catch (caught) {
    throw new TransparentSendError('recipient-address-invalid', caught);
  }
  const fixedOutputs = candidateOutputs.filter(
    (_, index) => index !== targetIndex,
  );
  if (fixedOutputs.length > 0) normalizeSendOutputs(fixedOutputs, snapshot.network, args.orchardHeight);
  const fixedTotalSats = fixedOutputs.reduce(
    (total, output) => total + output.amountSats,
    BigInt(0),
  );
  let low = DUST_LIMIT_SATS;
  let high = totalSats - fixedTotalSats;
  let best: MaxTransparentSendAmount | null = null;

  while (low <= high) {
    const amountSats = (low + high) / BigInt(2);
    const selected = selectSpend({
      spendable,
      outputs: candidateOutputs.map((output, index) => ({
        address: output.address,
        amount: index === targetIndex ? amountSats : output.amountSats,
      })),
      feePerVbyte,
      changeAddress: resolvedChangeAddress,
      network: snapshot.network,
      optimizeSelection: false,
    });
    if (selected?.tx) {
      best = {
        amountSats,
        feeSats: Number(selected.fee),
        inputCount: selected.inputs.length,
        outputCount: selected.outputCount,
        changeUsed: selected.change,
      };
      low = amountSats + BigInt(1);
    } else {
      high = amountSats - BigInt(1);
    }
  }

  if (!best) throw new TransparentSendError('insufficient-funds');
  return best;
};

export const estimateTransparentMultiSend = async ({
  orchardHeight,
  snapshot,
  outputs,
  feePerVbyte = DEFAULT_FEE_PER_VBYTE,
  changeAddress,
}: {
  orchardHeight?: number;
  snapshot: TransparentWalletSnapshot;
  outputs: TransparentSendOutput[];
  feePerVbyte?: bigint;
  changeAddress?: string;
}): Promise<TransparentSendEstimate> => {
  const normalizedOutputs = normalizeSendOutputs(outputs, snapshot.network, orchardHeight);
  const { spendable } = prepareSpendableInputs(snapshot);
  const selected = selectSpend({
    spendable,
    outputs: normalizedOutputs.map((output) => ({
      address: output.address,
      amount: output.amountSats,
    })),
    feePerVbyte,
    changeAddress: resolveChangeAddress(snapshot, changeAddress),
    network: snapshot.network,
  });
  const amountSats = normalizedOutputs.reduce(
    (total, output) => total + output.amountSats,
    BigInt(0),
  );

  if (selected?.tx) {
    const feeSats = Number(selected.fee);
    return {
      amountSats,
      feeSats,
      totalSats: amountSats + BigInt(feeSats),
      fitsAvailable: true,
      inputCount: selected.inputs.length,
      outputCount: selected.outputCount,
      changeUsed: selected.change,
    };
  }

  const targetIndex = normalizedOutputs.length - 1;
  const max = await calculateMaxTransparentSendAmount({
    snapshot,
    orchardHeight,
    outputs: normalizedOutputs,
    targetIndex,
    feePerVbyte,
    changeAddress,
  });
  return {
    amountSats,
    feeSats: max.feeSats,
    totalSats: amountSats + BigInt(max.feeSats),
    fitsAvailable: false,
    inputCount: max.inputCount,
    outputCount: max.outputCount,
    changeUsed: max.changeUsed,
  };
};

const txidCandidates = (txid: unknown) => {
  if (typeof txid === 'string') return [txid.toLowerCase()];
  if (!(txid instanceof Uint8Array)) return [];
  return [bytesToHex(txid), bytesToHex(Uint8Array.from(txid).reverse())];
};

const selectedSpendables = (
  inputs: readonly Record<string, unknown>[],
  spendable: readonly PreparedSpendableInput[],
) => {
  const byOutpoint = new Map(
    spendable.map((candidate) => [
      `${candidate.signer.txid.toLowerCase()}:${candidate.signer.vout}`,
      candidate,
    ]),
  );
  const resolved = inputs.map((input) => {
    if (!Number.isSafeInteger(input.index)) return undefined;
    return txidCandidates(input.txid)
      .map((txid) => byOutpoint.get(`${txid}:${String(input.index)}`))
      .find((candidate) => candidate !== undefined);
  });
  if (resolved.some((candidate) => candidate === undefined)) {
    throw new TransparentSendError('selected-input-unresolved');
  }
  const complete = resolved as PreparedSpendableInput[];
  const unique = new Set(
    complete.map(({ signer }) => `${signer.txid.toLowerCase()}:${signer.vout}`),
  );
  if (unique.size !== inputs.length) {
    throw new TransparentSendError('selected-input-unresolved');
  }
  return complete;
};

const outputScriptHex = (output: Record<string, unknown>, network?: NitoNetwork) => {
  if (output.script instanceof Uint8Array) return bytesToHex(output.script);
  if (typeof output.address !== 'string') {
    throw new TransparentSendError('signed-transaction-mismatch');
  }
  try {
    return bytesToHex(scriptPubKeyForNitoAddress(output.address, network));
  } catch (caught) {
    throw new TransparentSendError('signed-transaction-mismatch', caught);
  }
};

const assertSignedTemplateMatches = (
  expectedInputs: readonly Record<string, unknown>[],
  expectedOutputs: readonly Record<string, unknown>[],
  signed: btc.Transaction,
  network?: NitoNetwork,
) => {
  if (
    signed.inputsLength !== expectedInputs.length ||
    signed.outputsLength !== expectedOutputs.length
  ) {
    throw new TransparentSendError('signed-transaction-mismatch');
  }
  for (let index = 0; index < expectedInputs.length; index += 1) {
    const expected = expectedInputs[index]!;
    const actual = signed.getInput(index) as Record<string, unknown>;
    if (
      expected.index !== actual.index ||
      (expected.sequence ?? btc.DEFAULT_SEQUENCE) !== actual.sequence ||
      !txidCandidates(expected.txid).some((txid) =>
        txidCandidates(actual.txid).includes(txid),
      )
    ) {
      throw new TransparentSendError('signed-transaction-mismatch');
    }
  }
  for (let index = 0; index < expectedOutputs.length; index += 1) {
    const expected = expectedOutputs[index]!;
    const actual = signed.getOutput(index) as Record<string, unknown>;
    if (
      BigInt(String(expected.amount)) !== BigInt(String(actual.amount)) ||
      outputScriptHex(expected, network) !== outputScriptHex(actual, network)
    ) {
      throw new TransparentSendError('signed-transaction-mismatch');
    }
  }
};

const sessionSignersFor = (
  snapshot: TransparentWalletSnapshot,
  sources: readonly PreparedSpendableInput[],
): HdSigner[] | SingleKeySigner[] => {
  const signers = sources.map(({ signer }) => signer);
  if (snapshot.sourceKind === 'single-private-key') {
    if (signers.every((signer) => !('path' in signer))) {
      return signers as SingleKeySigner[];
    }
  } else if (signers.every((signer) => 'path' in signer)) {
    return signers as HdSigner[];
  }
  throw new TransparentSendError('signing-material-unavailable');
};

const signTransactionTemplate = async ({
  sessionId,
  snapshot,
  transaction,
  sources,
  signPsbt,
  shield,
}: {
  sessionId: string;
  snapshot: TransparentWalletSnapshot;
  transaction: btc.Transaction;
  sources: readonly PreparedSpendableInput[];
  signPsbt: TransparentPsbtSigner;
  shield?: ShieldRequest;
}) => {
  const expectedInputs = Array.from(
    { length: transaction.inputsLength },
    (_, index) => transaction.getInput(index) as Record<string, unknown>,
  );
  const expectedOutputs = Array.from(
    { length: transaction.outputsLength },
    (_, index) => transaction.getOutput(index) as Record<string, unknown>,
  );
  try {
    const signed = await signPsbt(
      sessionId,
      bytesToBase64(transaction.toPSBT(0)),
      sessionSignersFor(snapshot, sources),
      shield,
    );
    const signedTransaction = btc.Transaction.fromPSBT(
      base64ToBytes(signed.psbtBase64),
      { allowLegacyWitnessUtxo: sources.some(({ signer }) => signer.privateParent !== undefined) },
    );
    assertSignedTemplateMatches(
      expectedInputs,
      expectedOutputs,
      signedTransaction,
      snapshot.network,
    );
    signedTransaction.finalize();
    if (Boolean(shield) !== Boolean(signed.shield)) throw new TransparentSendError('signed-transaction-mismatch');
    return { signedTransaction, envelope: signed.shield };
  } catch (caught) {
    if (caught instanceof TransparentSendError) throw caught;
    throw new TransparentSendError('signature-invalid', caught);
  }
};

const buildTransparentTx = async ({
  sessionId,
  snapshot,
  outputs,
  signPsbt,
  feePerVbyte = DEFAULT_FEE_PER_VBYTE,
  changeAddress,
  getShieldAnchor,
  optimizeSelection = true,
}: {
  sessionId: string;
  snapshot: TransparentWalletSnapshot;
  outputs: { address: string; amount: bigint }[];
  signPsbt: TransparentPsbtSigner;
  feePerVbyte?: bigint;
  changeAddress?: string;
  getShieldAnchor?: () => Promise<string>;
  optimizeSelection?: boolean;
}): Promise<PreparedTransparentTx> => {
  if (sessionId.trim() === '') {
    throw new TransparentSendError('signing-material-unavailable');
  }
  const { spendable } = prepareSpendableInputs(snapshot);
  const selected = selectSpend({
    spendable,
    outputs,
    feePerVbyte,
    changeAddress: resolveChangeAddress(snapshot, changeAddress),
    network: snapshot.network,
    optimizeSelection,
  });
  if (!selected?.tx) throw new TransparentSendError('insufficient-funds');
  const sources = selectedSpendables(
    selected.inputs as Record<string, unknown>[],
    spendable,
  );
  const shieldRecipients = outputs.filter(output => isOrchardRecipient(output.address, snapshot.network))
    .map(output => ({ orchardRawHex: decodeOrchardAddress(output.address, snapshot.network ?? 'mainnet'), amountSats: output.amount.toString() }));
  if (shieldRecipients.length && !getShieldAnchor) throw new TransparentSendError('signing-material-unavailable');
  const { signedTransaction, envelope } = await signTransactionTemplate({
    sessionId, snapshot, transaction: selected.tx, sources, signPsbt,
    shield: shieldRecipients.length && getShieldAnchor ? {
      expectedRoot: await getShieldAnchor(), recipients: shieldRecipients, feeSats: selected.fee.toString(),
    } : undefined,
  });
  const payment = envelope ? assembleShieldTransaction(signedTransaction, envelope) : undefined;
  if (payment && payment.shieldedSats !== shieldRecipients.reduce((sum, output) => sum + BigInt(output.amountSats), BigInt(0))) {
    throw new TransparentSendError('signed-transaction-mismatch');
  }
  const hex = payment?.hex ?? signedTransaction.hex;
  if ((payment?.weight ?? signedTransaction.weight) > MAX_STANDARD_TX_WEIGHT) throw new TransparentSendError('transaction-too-large');

  const ownedAddressByScript = new Map(
    snapshot.addresses.map((owner) => [
      owner.scriptHex.toLowerCase(),
      owner.address,
    ]),
  );
  const walletOutputs = (selected.outputs as Record<string, unknown>[]).flatMap(
    (output, vout) => {
      const address = ownedAddressByScript.get(outputScriptHex(output, snapshot.network));
      const amount = BigInt(String(output.amount));
      if (!address || amount > BigInt(Number.MAX_SAFE_INTEGER)) return [];
      return [{ vout, valueSats: Number(amount), address }];
    },
  );

  return {
    txid: payment?.txid ?? signedTransaction.id,
    hex,
    ...(envelope && { shield: { ...envelope, transparentHex: signedTransaction.hex } }),
    feeSats: Number(selected.fee),
    inputCount: selected.inputs.length,
    outputCount: selected.outputCount,
    changeUsed: selected.change,
    walletInputs: sources.map(({ signer, valueSats, address }) => ({
      txid: signer.txid,
      vout: signer.vout,
      valueSats,
      address,
    })),
    walletOutputs,
  };
};

export const buildTransparentMultiSend = async ({
  sessionId,
  orchardHeight,
  snapshot,
  outputs,
  signPsbt,
  feePerVbyte = DEFAULT_FEE_PER_VBYTE,
  changeAddress,
  getShieldAnchor,
}: {
  sessionId: string;
  orchardHeight?: number;
  snapshot: TransparentWalletSnapshot;
  outputs: TransparentSendOutput[];
  signPsbt: TransparentPsbtSigner;
  feePerVbyte?: bigint;
  changeAddress?: string;
  getShieldAnchor?: () => Promise<string>;
}): Promise<PreparedTransparentSend> => {
  const recipients = normalizeSendOutputs(outputs, snapshot.network, orchardHeight);
  const transaction = await buildTransparentTx({
    sessionId,
    snapshot,
    outputs: recipients.map(({ address, amountSats }) => ({
      address,
      amount: amountSats,
    })),
    signPsbt,
    feePerVbyte,
    changeAddress,
    getShieldAnchor,
  });
  return { ...transaction, recipients };
};

export const buildTransparentSend = ({
  sessionId,
  snapshot,
  toAddress,
  amountSats,
  signPsbt,
  feePerVbyte = DEFAULT_FEE_PER_VBYTE,
  changeAddress,
}: {
  sessionId: string;
  snapshot: TransparentWalletSnapshot;
  toAddress: string;
  amountSats: bigint;
  signPsbt: TransparentPsbtSigner;
  feePerVbyte?: bigint;
  changeAddress?: string;
}): Promise<PreparedTransparentSend> =>
  buildTransparentMultiSend({
    sessionId,
    snapshot,
    outputs: [{ address: toAddress, amountSats }],
    signPsbt,
    feePerVbyte,
    changeAddress,
  });

const RBF_INPUT_VBYTES: Record<ScannedAddress['scriptType'], number> = {
  p2pkh: 148,
  'p2sh-p2wpkh': 91,
  p2wpkh: 68,
  p2tr: 58,
};
const RBF_OUTPUT_VBYTES: Record<ScannedAddress['scriptType'], number> = {
  p2pkh: 34,
  'p2sh-p2wpkh': 32,
  p2wpkh: 31,
  p2tr: 43,
};

const validateRbfOriginal = (
  snapshot: TransparentWalletSnapshot,
  original: PreparedTransparentTx,
  returnAddress: string,
) => {
  let transaction: btc.Transaction;
  let shieldedSats = BigInt(0);
  let originalId: string;
  try {
    transaction = btc.Transaction.fromRaw(hexToBytes(original.shield?.transparentHex ?? original.hex));
    originalId = transaction.id;
    if (original.shield) {
      const payment = assembleShieldTransaction(transaction, original.shield);
      if (payment.hex !== original.hex || payment.shieldedSats <= BigInt(0)) throw new Error('Invalid shielding transaction');
      originalId = payment.txid;
      shieldedSats = payment.shieldedSats;
    }
  } catch (caught) {
    throw new TransparentSendError('rbf-original-mismatch', caught);
  }
  if (originalId !== original.txid.toLowerCase()) {
    throw new TransparentSendError('rbf-original-mismatch');
  }
  if (transaction.inputsLength !== original.walletInputs.length) {
    throw new TransparentSendError('rbf-original-mismatch');
  }
  const inputByOutpoint = new Map(
    original.walletInputs.map((input) => [
      `${input.txid.toLowerCase()}:${input.vout}`,
      input,
    ]),
  );
  const transactionInputs = Array.from(
    { length: transaction.inputsLength },
    (_, index) => transaction.getInput(index) as Record<string, unknown>,
  );
  if (
    transactionInputs.some(
      (input) =>
        typeof input.sequence !== 'number' || input.sequence >= 0xffff_fffe,
    )
  ) {
    throw new TransparentSendError('rbf-unavailable');
  }
  const orderedWalletInputs = transactionInputs.map((input) => {
    if (!Number.isSafeInteger(input.index)) {
      throw new TransparentSendError('rbf-original-mismatch');
    }
    const match = txidCandidates(input.txid)
      .map((txid) => inputByOutpoint.get(`${txid}:${String(input.index)}`))
      .find((candidate) => candidate !== undefined);
    if (!match) throw new TransparentSendError('rbf-original-mismatch');
    return match;
  });
  if (new Set(orderedWalletInputs).size !== original.walletInputs.length) {
    throw new TransparentSendError('rbf-original-mismatch');
  }

  const originalInputSats = orderedWalletInputs.reduce(
    (total, input) => total + BigInt(input.valueSats),
    BigInt(0),
  );
  const originalOutputSats = Array.from(
    { length: transaction.outputsLength },
    (_, index) => BigInt(String(transaction.getOutput(index).amount)),
  ).reduce((total, amount) => total + amount, BigInt(0));
  if (
    originalInputSats - originalOutputSats - shieldedSats !== BigInt(original.feeSats) ||
    original.feeSats <= 0
  ) {
    throw new TransparentSendError('rbf-original-mismatch');
  }

  const originalOutpoints = new Set(
    orderedWalletInputs.map(
      (input) => `${input.txid.toLowerCase()}:${input.vout}`,
    ),
  );
  const selectedSnapshot = {
    ...snapshot,
    utxos: snapshot.utxos.filter((utxo) =>
      originalOutpoints.has(`${utxo.txid.toLowerCase()}:${utxo.vout}`),
    ),
  };
  if (selectedSnapshot.utxos.length !== orderedWalletInputs.length) {
    throw new TransparentSendError('rbf-original-mismatch');
  }
  const { spendable } = prepareSpendableInputs(selectedSnapshot);
  const preparedByOutpoint = new Map(
    spendable.map((source) => [
      `${source.signer.txid.toLowerCase()}:${source.signer.vout}`,
      source,
    ]),
  );
  const sources = orderedWalletInputs.map((input) => {
    const source = preparedByOutpoint.get(
      `${input.txid.toLowerCase()}:${input.vout}`,
    );
    if (
      !source ||
      source.valueSats !== input.valueSats ||
      source.address !== input.address
    ) {
      throw new TransparentSendError('rbf-original-mismatch');
    }
    return source;
  });
  const resolvedReturnAddress = resolveChangeAddress(snapshot, returnAddress);
  const returnOwner = snapshot.addresses.find(
    (owner) => owner.address === resolvedReturnAddress,
  );
  if (!returnOwner) throw new TransparentSendError('change-address-not-owned');
  return {
    transaction,
    sources,
    returnAddress: resolvedReturnAddress,
    returnOwner,
    inputSats: originalInputSats,
  };
};

export const estimateTransparentRbfCancellation = ({
  snapshot,
  original,
  returnAddress,
  feePerVbyte = DEFAULT_FEE_PER_VBYTE,
}: {
  snapshot: TransparentWalletSnapshot;
  original: PreparedTransparentTx;
  returnAddress: string;
  feePerVbyte?: bigint;
}): TransparentRbfCancellationQuote => {
  validateFeeRate(feePerVbyte);
  const context = validateRbfOriginal(snapshot, original, returnAddress);
  const originalRate = BigInt(
    Math.ceil(original.feeSats / (original.shield
      ? shieldTransactionSize(hexToBytes(original.shield.effectsHex)[45]!, context.transaction.vsize)
      : context.transaction.vsize)),
  );
  const replacementRate = [feePerVbyte, originalRate + BigInt(1)].reduce(
    (highest, candidate) => (candidate > highest ? candidate : highest),
  );
  const inputVbytes = context.sources.reduce((total, source) => {
    const owner = snapshot.addresses.find(
      (candidate) => candidate.address === source.address,
    );
    if (!owner) throw new TransparentSendError('rbf-original-mismatch');
    return total + RBF_INPUT_VBYTES[owner.scriptType];
  }, 0);
  const estimatedVbytes =
    11 +
    inputVbytes +
    RBF_OUTPUT_VBYTES[context.returnOwner.scriptType] +
    Math.max(4, context.sources.length);
  const replacementFee = [
    replacementRate * BigInt(estimatedVbytes),
    BigInt(original.feeSats) +
      RBF_MINIMUM_ABSOLUTE_INCREASE_PER_VBYTE * BigInt(estimatedVbytes),
  ].reduce((highest, candidate) => (candidate > highest ? candidate : highest));
  const outputSats = context.inputSats - replacementFee;
  if (
    replacementFee > BigInt(Number.MAX_SAFE_INTEGER) ||
    outputSats > BigInt(Number.MAX_SAFE_INTEGER) ||
    outputSats < DUST_LIMIT_SATS
  ) {
    throw new TransparentSendError('rbf-insufficient-funds');
  }
  return {
    replacesTxid: original.txid,
    returnAddress: context.returnAddress,
    originalFeeSats: original.feeSats,
    feeSats: Number(replacementFee),
    outputSats: Number(outputSats),
    estimatedVbytes,
    feePerVbyte: replacementRate,
  };
};

export const buildTransparentRbfCancellation = async ({
  sessionId,
  snapshot,
  original,
  returnAddress,
  signPsbt,
  feePerVbyte = DEFAULT_FEE_PER_VBYTE,
}: {
  sessionId: string;
  snapshot: TransparentWalletSnapshot;
  original: PreparedTransparentTx;
  returnAddress: string;
  signPsbt: TransparentPsbtSigner;
  feePerVbyte?: bigint;
}): Promise<PreparedTransparentRbfCancellation> => {
  if (sessionId.trim() === '') {
    throw new TransparentSendError('signing-material-unavailable');
  }
  const context = validateRbfOriginal(snapshot, original, returnAddress);
  const quote = estimateTransparentRbfCancellation({
    snapshot,
    original,
    returnAddress,
    feePerVbyte,
  });
  const transaction = new btc.Transaction();
  for (const source of context.sources) {
    transaction.addInput({
      ...cloneInput(source.input),
      sequence: RBF_SEQUENCE,
    } as Parameters<typeof transaction.addInput>[0]);
  }
  transaction.addOutputAddress(
    quote.returnAddress,
    BigInt(quote.outputSats),
    NITO_NETWORKS[snapshot.network ?? 'mainnet'].address,
  );
  const { signedTransaction } = await signTransactionTemplate({
    sessionId,
    snapshot,
    transaction,
    sources: context.sources,
    signPsbt,
  });
  if (
    signedTransaction.weight > MAX_STANDARD_TX_WEIGHT ||
    signedTransaction.vsize > quote.estimatedVbytes ||
    BigInt(quote.feeSats) <
      quote.feePerVbyte * BigInt(signedTransaction.vsize) ||
    BigInt(quote.feeSats) <
      BigInt(original.feeSats) +
        RBF_MINIMUM_ABSOLUTE_INCREASE_PER_VBYTE *
          BigInt(signedTransaction.vsize)
  ) {
    throw new TransparentSendError('rbf-replacement-fee');
  }
  return {
    replacesTxid: original.txid,
    txid: signedTransaction.id,
    hex: signedTransaction.hex,
    feeSats: quote.feeSats,
    inputCount: context.sources.length,
    outputCount: 1,
    changeUsed: false,
    walletInputs: context.sources.map(({ signer, valueSats, address }) => ({
      txid: signer.txid,
      vout: signer.vout,
      valueSats,
      address,
    })),
    walletOutputs: [
      {
        vout: 0,
        valueSats: quote.outputSats,
        address: quote.returnAddress,
      },
    ],
  };
};

const CONSOLIDATION_MIN_UTXOS = 21;
const CONSOLIDATION_TARGET_OUTPUTS = 9;
const CONSOLIDATION_MIN_SATS_PER_OUTPUT = BigInt(5_000);
const MAX_STANDARD_CONSOLIDATION_VBYTES = 90_000;
const CONSOLIDATION_TX_OVERHEAD_VBYTES = 11;
const CONSOLIDATION_OUTPUT_VBYTES = 31;
const CONSOLIDATION_INPUT_VBYTES: Record<string, number> = {
  p2pkh: 148,
  'p2sh-p2wpkh': 91,
  p2wpkh: 68,
  p2tr: 58,
};
const CONSOLIDATION_OUTPUT_STEPS = [CONSOLIDATION_TARGET_OUTPUTS, 4, 2, 1];

const calculateMaxEqualSplit = ({
  snapshot,
  toAddress,
  outputCount,
  feePerVbyte,
}: {
  snapshot: TransparentWalletSnapshot;
  toAddress: string;
  outputCount: number;
  feePerVbyte: bigint;
}) => {
  const { spendable, totalSats } = prepareSpendableInputs(snapshot);
  const count = BigInt(outputCount);
  let low = DUST_LIMIT_SATS;
  let high = totalSats / count;
  let best:
    | {
        perOutput: bigint;
        feeSats: number;
        inputCount: number;
        outputCount: number;
        changeUsed: boolean;
      }
    | undefined;

  while (low <= high) {
    const perOutput = (low + high) / BigInt(2);
    const outputs = Array.from({ length: outputCount }, () => ({
      address: toAddress,
      amount: perOutput,
    }));
    const selected = selectSpend({
      spendable,
      outputs,
      feePerVbyte,
      changeAddress: toAddress,
      optimizeSelection: false,
      network: snapshot.network,
    });
    if (selected?.tx) {
      best = {
        perOutput,
        feeSats: Number(selected.fee),
        inputCount: selected.inputs.length,
        outputCount: selected.outputCount,
        changeUsed: selected.change,
      };
      low = perOutput + BigInt(1);
    } else {
      high = perOutput - BigInt(1);
    }
  }
  return best;
};

export const planTransparentConsolidation = ({
  snapshot,
  toAddress,
  feePerVbyte = DEFAULT_FEE_PER_VBYTE,
}: {
  snapshot: TransparentWalletSnapshot;
  toAddress: string;
  feePerVbyte?: bigint;
}): TransparentConsolidationPlan => {
  validateFeeRate(feePerVbyte);
  const resolvedAddress = resolveChangeAddress(snapshot, toAddress);
  const confirmedUtxos = snapshot.utxos
    .filter(isTransparentUtxoSpendable)
    .sort((left, right) => left.valueSats - right.valueSats);
  if (confirmedUtxos.length < CONSOLIDATION_MIN_UTXOS) {
    throw new TransparentSendError('consolidation-not-enough-utxos');
  }

  const scriptTypes = new Map(
    snapshot.addresses.map((address) => [address.address, address.scriptType]),
  );
  const outputsBaseVbytes =
    CONSOLIDATION_TX_OVERHEAD_VBYTES +
    CONSOLIDATION_TARGET_OUTPUTS * CONSOLIDATION_OUTPUT_VBYTES;
  const batches: (typeof confirmedUtxos)[] = [];
  let batch: typeof confirmedUtxos = [];
  let estimatedVbytes = outputsBaseVbytes;
  for (const utxo of confirmedUtxos) {
    const inputVbytes =
      CONSOLIDATION_INPUT_VBYTES[scriptTypes.get(utxo.address) ?? 'p2wpkh'] ??
      148;
    if (
      batch.length > 0 &&
      estimatedVbytes + inputVbytes > MAX_STANDARD_CONSOLIDATION_VBYTES
    ) {
      batches.push(batch);
      batch = [];
      estimatedVbytes = outputsBaseVbytes;
    }
    batch.push(utxo);
    estimatedVbytes += inputVbytes;
  }
  if (batch.length > 0) batches.push(batch);
  const usefulBatches = batches.filter((candidate) => candidate.length >= 2);
  if (usefulBatches.length === 0) {
    throw new TransparentSendError('consolidation-unavailable');
  }

  const transactions = usefulBatches.map((utxos) => {
    const batchSnapshot = { ...snapshot, utxos };
    for (const target of CONSOLIDATION_OUTPUT_STEPS) {
      const outputCount = Math.min(target, utxos.length);
      if (outputCount < 1) continue;
      const split = calculateMaxEqualSplit({
        snapshot: batchSnapshot,
        toAddress: resolvedAddress,
        outputCount,
        feePerVbyte,
      });
      if (
        !split ||
        split.perOutput < CONSOLIDATION_MIN_SATS_PER_OUTPUT ||
        split.inputCount !== utxos.length ||
        split.changeUsed ||
        split.outputCount !== outputCount
      ) {
        continue;
      }
      return {
        outpoints: utxos.map(({ txid, vout }) => ({ txid, vout })),
        outputs: Array.from({ length: outputCount }, () => ({
          address: resolvedAddress,
          amountSats: split.perOutput,
        })),
        feeSats: split.feeSats,
        inputCount: split.inputCount,
        outputCount: split.outputCount,
      };
    }
    throw new TransparentSendError('consolidation-unavailable');
  });

  return {
    transactions,
    inputCount: transactions.reduce(
      (total, transaction) => total + transaction.inputCount,
      0,
    ),
    outputCount: transactions.reduce(
      (total, transaction) => total + transaction.outputCount,
      0,
    ),
    totalFeeSats: transactions.reduce(
      (total, transaction) => total + transaction.feeSats,
      0,
    ),
  };
};

export const buildTransparentConsolidation = async ({
  sessionId,
  snapshot,
  toAddress,
  signPsbt,
  feePerVbyte = DEFAULT_FEE_PER_VBYTE,
}: {
  sessionId: string;
  snapshot: TransparentWalletSnapshot;
  toAddress: string;
  signPsbt: TransparentPsbtSigner;
  feePerVbyte?: bigint;
}): Promise<PreparedTransparentConsolidation> => {
  const plan = planTransparentConsolidation({
    snapshot,
    toAddress,
    feePerVbyte,
  });
  const utxoByOutpoint = new Map(
    snapshot.utxos.map((utxo) => [`${utxo.txid}:${utxo.vout}`, utxo]),
  );
  const transactions: PreparedTransparentTx[] = [];
  for (const planned of plan.transactions) {
    const utxos = planned.outpoints.map(({ txid, vout }) => {
      const utxo = utxoByOutpoint.get(`${txid}:${vout}`);
      if (!utxo) throw new TransparentSendError('consolidation-unavailable');
      return utxo;
    });
    const transaction = await buildTransparentTx({
      sessionId,
      snapshot: { ...snapshot, utxos },
      outputs: planned.outputs.map(({ address, amountSats }) => ({
        address,
        amount: amountSats,
      })),
      signPsbt,
      feePerVbyte,
      changeAddress: toAddress,
      optimizeSelection: false,
    });
    if (
      transaction.inputCount !== planned.inputCount ||
      transaction.outputCount !== planned.outputCount ||
      transaction.feeSats !== planned.feeSats ||
      transaction.changeUsed
    ) {
      throw new TransparentSendError('signed-transaction-mismatch');
    }
    transactions.push(transaction);
  }
  return {
    transactions,
    inputCount: plan.inputCount,
    outputCount: plan.outputCount,
    totalFeeSats: plan.totalFeeSats,
  };
};
