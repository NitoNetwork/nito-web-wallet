import type { DerivedAddress } from '../crypto/workerProtocol';
import {
  deriveHdPath,
  hdAccountForNetwork,
  HD_ACCOUNT_TEMPLATES,
  LEGACY_ACCOUNT_ONE_TEMPLATES,
  type HdAddressSequence,
  type HdScanRequirement,
} from '../domain/wallet-policy';
import { scriptPubKeyForNitoAddress } from '../network/electrum';
import type { NitoNetwork } from '../network/nitoNetworks';
import type { HdAddressDeriver, ScannedAddress } from './transparentScan';

export type IssuedHdAddress = HdAddressSequence & {
  index: number;
} & DerivedAddress;

const ALL_TEMPLATES = [
  ...HD_ACCOUNT_TEMPLATES,
  ...LEGACY_ACCOUNT_ONE_TEMPLATES,
];
const isHex = (value: string) =>
  value.length > 0 && value.length % 2 === 0 && /^[0-9a-f]+$/iu.test(value);
const bytesToHex = (value: Uint8Array) =>
  Array.from(value, (byte) => byte.toString(16).padStart(2, '0')).join('');

const sequenceId = (sequence: HdAddressSequence) =>
  `${sequence.account}:${sequence.accountKey}:${sequence.branch}`;

const templateFor = (sequence: HdAddressSequence, network: NitoNetwork) => {
  const accountPathSuffix = `/${sequence.account}'`;
  const template = ALL_TEMPLATES.find(
    (candidate) =>
      candidate.key === sequence.accountKey &&
      candidate.accountPath.endsWith(accountPathSuffix),
  );
  if (!template) throw new Error('Unsupported HD address sequence.');
  return hdAccountForNetwork(template, network);
};

const lastUsedIndex = (
  addresses: readonly ScannedAddress[],
  accountPath: string,
  sequence: HdAddressSequence,
) =>
  addresses.reduce(
    (highest, address) =>
      address.ownerKind === 'hd' &&
      address.accountPath === accountPath &&
      address.branch === sequence.branch &&
      address.used
        ? Math.max(highest, address.index)
        : highest,
    -1,
  );

const knownAddressAtIndex = (
  addresses: readonly ScannedAddress[],
  accountPath: string,
  sequence: HdAddressSequence,
  index: number,
): Extract<ScannedAddress, { ownerKind: 'hd' }> | undefined =>
  addresses.find(
    (address): address is Extract<ScannedAddress, { ownerKind: 'hd' }> =>
      address.ownerKind === 'hd' &&
      address.accountPath === accountPath &&
      address.branch === sequence.branch &&
      address.index === index,
  );

const validateDerivedAddress = (
  derived: readonly DerivedAddress[],
  expectedPath: string,
  expectedScriptType: DerivedAddress['scriptType'],
  network: NitoNetwork,
) => {
  if (derived.length !== 1)
    throw new Error('Address derivation returned a partial batch.');
  const address = derived[0];
  if (
    !address ||
    address.path !== expectedPath ||
    address.scriptType !== expectedScriptType ||
    address.address.trim() === '' ||
    !isHex(address.publicKeyHex) ||
    !isHex(address.scriptHex) ||
    bytesToHex(scriptPubKeyForNitoAddress(address.address, network)) !==
      address.scriptHex.toLowerCase()
  ) {
    throw new Error(
      'Address derivation returned inconsistent public material.',
    );
  }
  return address;
};

/** Current-page receive/change allocation. Locking or closing destroys it. */
export class HdAddressManager {
  private readonly issued = new Map<string, IssuedHdAddress>();
  private readonly issuedIndices = new Map<string, Set<number>>();
  private reservationQueue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly sessionId: string,
    private readonly deriveAddresses: HdAddressDeriver,
    private readonly network: NitoNetwork = 'mainnet',
  ) {}

  scanRequirements = async (): Promise<HdScanRequirement[]> =>
    [...this.issued.values()].map(({ account, accountKey, branch, index }) => ({
      account,
      accountKey,
      branch,
      highestIssuedIndex: [
        ...(this.issuedIndices.get(
          sequenceId({ account, accountKey, branch }),
        ) ?? []),
      ].reduce((highest, issuedIndex) => Math.max(highest, issuedIndex), index),
    }));

  /**
   * Address shown when a receive family is opened. The first display is always
   * index zero; an address explicitly requested later remains selected for the
   * lifetime of this in-memory session.
   */
  async currentOrPrimary(
    sequence: HdAddressSequence,
    knownAddresses: readonly ScannedAddress[],
  ): Promise<IssuedHdAddress> {
    const current = this.issued.get(sequenceId(sequence));
    if (current) return current;
    return this.deriveOrReuseKnown(sequence, 0, knownAddresses);
  }

  async currentOrReserve(
    sequence: HdAddressSequence,
    knownAddresses: readonly ScannedAddress[],
  ): Promise<IssuedHdAddress> {
    const current = this.issued.get(sequenceId(sequence));
    const { accountPath } = templateFor(sequence, this.network);
    const usedThrough = lastUsedIndex(knownAddresses, accountPath, sequence);
    if (current && current.index > usedThrough) return current;
    return this.deriveOrReuseKnown(sequence, usedThrough + 1, knownAddresses);
  }

  async reserveNew(
    sequence: HdAddressSequence,
    knownAddresses: readonly ScannedAddress[],
  ): Promise<IssuedHdAddress> {
    const reservation = this.reservationQueue.then(() =>
      this.reserveNext(sequence, knownAddresses),
    );
    this.reservationQueue = reservation.catch(() => undefined);
    return reservation;
  }

  private async reserveNext(
    sequence: HdAddressSequence,
    knownAddresses: readonly ScannedAddress[],
  ): Promise<IssuedHdAddress> {
    const { accountPath } = templateFor(sequence, this.network);
    if (sequence.branch === 'external') {
      const unavailable = new Set(this.issuedIndices.get(sequenceId(sequence)));
      for (const address of knownAddresses) {
        if (
          address.ownerKind === 'hd' &&
          address.accountPath === accountPath &&
          address.branch === sequence.branch &&
          address.used
        ) {
          unavailable.add(address.index);
        }
      }
      let index = 0;
      while (unavailable.has(index)) index += 1;
      return this.deriveOrReuseKnown(sequence, index, knownAddresses);
    }
    const current = this.issued.get(sequenceId(sequence));
    const index = Math.max(
      lastUsedIndex(knownAddresses, accountPath, sequence) + 1,
      (current?.index ?? -1) + 1,
    );
    return this.deriveOrReuseKnown(sequence, index, knownAddresses);
  }

  private async deriveOrReuseKnown(
    sequence: HdAddressSequence,
    index: number,
    knownAddresses: readonly ScannedAddress[],
  ): Promise<IssuedHdAddress> {
    const template = templateFor(sequence, this.network);
    const path = deriveHdPath(template, sequence.branch, index);
    const known = knownAddressAtIndex(knownAddresses, template.accountPath, sequence, index);
    if (known) {
      const issued = {
        ...sequence,
        index,
        ...validateDerivedAddress([known], path, template.scriptType, this.network),
      };
      this.remember(issued);
      return issued;
    }
    return this.deriveAndRemember(sequence, index);
  }

  private async deriveAndRemember(
    sequence: HdAddressSequence,
    index: number,
  ): Promise<IssuedHdAddress> {
    const template = templateFor(sequence, this.network);
    const path = deriveHdPath(template, sequence.branch, index);
    const derived = await this.deriveAddresses(this.sessionId, [
      { path, scriptType: template.scriptType },
    ]);
    const issued = {
      ...sequence,
      index,
      ...validateDerivedAddress(derived, path, template.scriptType, this.network),
    };
    this.remember(issued);
    return issued;
  }

  private remember(address: IssuedHdAddress): void {
    const key = sequenceId(address);
    this.issued.set(key, address);
    const indices = this.issuedIndices.get(key) ?? new Set<number>();
    indices.add(address.index);
    this.issuedIndices.set(key, indices);
  }
}
