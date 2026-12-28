use std::cell::{OnceCell, RefCell};
use std::collections::{BTreeMap, BTreeSet, HashSet};

mod nullifiers;
use nullifiers::NullifierSet;
#[cfg(any(test, all(target_arch = "wasm32", not(target_os = "wasi"))))]
mod binary;
#[cfg(any(test, all(target_arch = "wasm32", not(target_os = "wasi"))))]
mod checkpoint;
mod witness_tree;
use orchard::{
    Anchor, Note,
    keys::{FullViewingKey, IncomingViewingKey, PreparedIncomingViewingKey, Scope},
    note::{ExtractedNoteCommitment, Nullifier},
    note_encryption::{CompactAction, OrchardDomain},
    tree::{MerkleHashOrchard, MerklePath},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use witness_tree::WitnessTree;
use zcash_note_encryption::{EphemeralKeyBytes, try_compact_note_decryption};

use crate::{CryptoError, SensitiveString, orchard_keys::branch_spending_key, parse_json};

const MAX_ACTIONS: usize = 4096;
pub(crate) const MAX_MONEY: u64 = 128_456_589_000_000_000;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ScanRequest {
    mnemonic: SensitiveString,
    #[serde(default)]
    bip39_passphrase: SensitiveString,
    expected_root: String,
    actions: Vec<Action>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Action {
    position: u32,
    nullifier: String,
    cmx: String,
    ephemeral_key: String,
    compact_ciphertext: String,
}

fn invalid_scan() -> CryptoError {
    CryptoError::InvalidRequest("Invalid Orchard compact snapshot".into())
}

pub(crate) fn parse_bytes<const SIZE: usize>(source: &str) -> Result<[u8; SIZE], CryptoError> {
    if source.len() != 2 * SIZE {
        return Err(invalid_scan());
    }
    let mut bytes = [0; SIZE];
    hex::decode_to_slice(source, &mut bytes).map_err(|_| invalid_scan())?;
    Ok(bytes)
}

pub(crate) struct OwnedNote {
    pub(crate) note: Note,
    pub(crate) position: u32,
    pub(crate) scope: Scope,
    pub(crate) path: MerklePath,
}

pub(crate) struct Snapshot {
    pub(crate) anchor: Anchor,
    pub(crate) unspent: Vec<OwnedNote>,
}

// The long-lived tree keeps the compact bytes only for unspent receipts.
// Expand them to the historical string ABI only when opening a witness.
#[derive(Clone)]
struct PackedAction {
    position: u32,
    nf: [u8; 32],
    cmx: [u8; 32],
    epk: [u8; 32],
    ciphertext: [u8; 52],
}

impl PackedAction {
    fn parse(item: &Action) -> Result<Self, CryptoError> {
        Ok(Self {
            position: item.position,
            nf: parse_bytes(&item.nullifier)?,
            cmx: parse_bytes(&item.cmx)?,
            epk: parse_bytes(&item.ephemeral_key)?,
            ciphertext: parse_bytes(&item.compact_ciphertext)?,
        })
    }

    fn expand(&self) -> Action {
        Action {
            position: self.position,
            nullifier: hex::encode(self.nf),
            cmx: hex::encode(self.cmx),
            ephemeral_key: hex::encode(self.epk),
            compact_ciphertext: hex::encode(self.ciphertext),
        }
    }

    fn compact(&self) -> Result<CompactAction, CryptoError> {
        let nf = Option::from(Nullifier::from_bytes(&self.nf)).ok_or_else(invalid_scan)?;
        let cmx = Option::from(ExtractedNoteCommitment::from_bytes(&self.cmx))
            .ok_or_else(invalid_scan)?;
        Ok(CompactAction::from_parts(
            nf,
            cmx,
            EphemeralKeyBytes(self.epk),
            self.ciphertext,
        ))
    }
}

struct Receipt {
    value: u64,
    nullifier: [u8; 32],
    index: Option<u32>,
}

impl From<DecryptedNote> for Receipt {
    fn from((note, _, nullifier, index): DecryptedNote) -> Self {
        Self {
            value: note.value().inner(),
            nullifier,
            index,
        }
    }
}

struct TrackedNote {
    action: PackedAction,
    value: u64,
}

struct ScanTree {
    tree: WitnessTree,
    // Retain duplicate-nullifier validation across pages without retaining every ciphertext.
    nullifiers: NullifierSet,
    notes: BTreeMap<[u8; 32], TrackedNote>,
    used_indices: BTreeSet<u32>,
}

impl Default for ScanTree {
    fn default() -> Self {
        Self {
            tree: WitnessTree::default(),
            nullifiers: NullifierSet::default(),
            notes: BTreeMap::new(),
            used_indices: BTreeSet::new(),
        }
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct NoteWitness {
    action: Action,
    path: [String; 32],
}

type ViewingKeys = Vec<(
    Scope,
    FullViewingKey,
    IncomingViewingKey,
    PreparedIncomingViewingKey,
)>;

thread_local! {
    static SCAN_TREE: RefCell<ScanTree> = RefCell::new(ScanTree::default());
    static SESSION_KEYS: OnceCell<ViewingKeys> = const { OnceCell::new() };
}

fn viewing_keys(mnemonic: &str, passphrase: &str) -> Result<ViewingKeys, CryptoError> {
    [Scope::External, Scope::Internal]
        .into_iter()
        .map(|scope| {
            let spending_key = branch_spending_key(mnemonic, passphrase, scope == Scope::Internal)?;
            let viewing_key = FullViewingKey::from(&spending_key);
            let incoming = viewing_key.to_ivk(scope);
            let prepared = incoming.prepare();
            Ok((scope, viewing_key, incoming, prepared))
        })
        .collect()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReaderCredentials {
    mnemonic: SensitiveString,
    #[serde(default)]
    bip39_passphrase: SensitiveString,
}

pub(crate) fn prepare_reader(request: &str) -> Result<Value, CryptoError> {
    let credentials: ReaderCredentials = parse_json(request)?;
    let keys = viewing_keys(&credentials.mnemonic, &credentials.bip39_passphrase)?;
    SESSION_KEYS.with(|slot| {
        slot.set(keys)
            .map_err(|_| CryptoError::InvalidRequest("Orchard reader already initialized".into()))
    })?;
    Ok(Value::Null)
}

fn compact_action(item: &Action) -> Result<CompactAction, CryptoError> {
    PackedAction::parse(item)?.compact()
}

type DecryptedNote = (Note, Scope, [u8; 32], Option<u32>);

fn checked_note(
    scope: Scope,
    viewing: &FullViewingKey,
    incoming: &IncomingViewingKey,
    note: Note,
    address: orchard::Address,
) -> Result<Option<DecryptedNote>, CryptoError> {
    let value = note.value().inner();
    if value == 0 {
        return Ok(None);
    }
    if value > MAX_MONEY {
        return Err(invalid_scan());
    }
    let index = if scope == Scope::External {
        let index = incoming
            .diversifier_index(&address)
            .ok_or_else(invalid_scan)?;
        u32::try_from(index).ok()
    } else {
        None
    };
    let nullifier = note.nullifier(viewing).to_bytes();
    Ok(Some((note, scope, nullifier, index)))
}

fn decrypt(
    keys: &ViewingKeys,
    action: &CompactAction,
) -> Result<Option<DecryptedNote>, CryptoError> {
    let domain = OrchardDomain::for_compact_action(action);
    for (scope, viewing, incoming, prepared) in keys {
        let Some((note, address)) = try_compact_note_decryption(&domain, prepared, action) else {
            continue;
        };
        if let Some(owned) = checked_note(*scope, viewing, incoming, note, address)? {
            return Ok(Some(owned));
        }
    }
    Ok(None)
}

// Batch the curve operations on this device. Keep positions in wire order and
// only try the change key on outputs not already identified as receipts.
fn decrypt_batch(
    keys: &ViewingKeys,
    actions: &[Action],
) -> Result<Vec<Option<DecryptedNote>>, CryptoError> {
    decrypt_packed(
        keys,
        &actions
            .iter()
            .map(PackedAction::parse)
            .collect::<Result<Vec<_>, _>>()?,
    )
}

fn decrypt_packed(
    keys: &ViewingKeys,
    actions: &[PackedAction],
) -> Result<Vec<Option<DecryptedNote>>, CryptoError> {
    if actions.len() < 4 {
        return actions
            .iter()
            .map(|item| decrypt(keys, &item.compact()?))
            .collect();
    }
    let mut pending = actions
        .iter()
        .map(|item| {
            let compact = item.compact()?;
            Ok((OrchardDomain::for_compact_action(&compact), compact))
        })
        .collect::<Result<Vec<_>, CryptoError>>()?;
    let mut positions: Vec<_> = (0..actions.len()).collect();
    let mut notes = vec![None; actions.len()];
    for (scope, viewing, incoming, prepared) in keys {
        if pending.is_empty() {
            break;
        }
        let results = zcash_note_encryption::batch::try_compact_note_decryption(
            std::slice::from_ref(prepared),
            &pending,
        );
        if results.len() != pending.len() {
            return Err(invalid_scan());
        }
        for (&position, result) in positions.iter().zip(results) {
            if let Some(((note, address), _)) = result {
                notes[position] = checked_note(*scope, viewing, incoming, note, address)?;
            }
        }
        if *scope == Scope::External {
            let mut indices = positions.iter();
            pending.retain(|_| indices.next().is_some_and(|&i| notes[i].is_none()));
            positions.retain(|&position| notes[position].is_none());
        }
    }
    Ok(notes)
}

pub(crate) fn scan_mempool(request: &str) -> Result<Value, CryptoError> {
    let actions: Vec<Action> = parse_json(request)?;
    if actions.len() > MAX_ACTIONS {
        return Err(invalid_scan());
    }
    SESSION_KEYS.with(|slot| {
        let keys = slot.get().ok_or_else(invalid_scan)?;
        let mut receipts = Vec::new();
        for (i, owned) in decrypt_batch(keys, &actions)?.into_iter().enumerate() {
            if let Some((note, _, _, _)) = owned {
                receipts.push(json!({"index": i, "valueSats": note.value().inner().to_string()}));
            }
        }
        Ok(json!(receipts))
    })
}

impl ScanTree {
    fn append(
        &mut self,
        keys: &ViewingKeys,
        actions: Vec<Action>,
    ) -> Result<Vec<u32>, CryptoError> {
        if actions.len() > MAX_ACTIONS {
            return Err(invalid_scan());
        }
        let actions = actions
            .iter()
            .map(PackedAction::parse)
            .collect::<Result<Vec<_>, _>>()?;
        let decrypted = decrypt_packed(keys, &actions)?
            .into_iter()
            .map(|note| note.map(Receipt::from))
            .collect();
        self.commit(actions, decrypted)
    }

    // One writer commits the fully decrypted batch in blockchain order.
    fn commit(
        &mut self,
        actions: Vec<PackedAction>,
        decrypted: Vec<Option<Receipt>>,
    ) -> Result<Vec<u32>, CryptoError> {
        if actions.len() != decrypted.len() || actions.len() > MAX_ACTIONS {
            return Err(invalid_scan());
        }
        let mut related = Vec::new();
        for (action, owned) in actions.into_iter().zip(decrypted) {
            if u64::from(action.position) != self.tree.size() {
                return Err(invalid_scan());
            }
            let nf = action.nf;
            // A restored index must hydrate both the spend and any receipt
            // lookup before the ordered writer may mutate the tree.
            if self.nullifiers.missing(&nf).is_some()
                || owned
                    .as_ref()
                    .is_some_and(|note| self.nullifiers.missing(&note.nullifier).is_some())
            {
                return Err(invalid_scan());
            }
            let leaf = Option::from(MerkleHashOrchard::from_bytes(&action.cmx))
                .ok_or_else(invalid_scan)?;
            if !self.nullifiers.insert(nf) {
                return Err(invalid_scan());
            }
            let spent = self.notes.remove(&nf);
            if let Some(old) = &spent {
                self.tree.forget(old.action.position)?;
            }
            let position = action.position;
            let track = owned
                .as_ref()
                .is_some_and(|note| !self.nullifiers.contains(&note.nullifier));
            self.tree.append(leaf, track)?;
            if let Some(Receipt {
                value,
                nullifier,
                index,
            }) = owned
            {
                self.used_indices.extend(index);
                if track
                    && let Some(old) = self.notes.insert(nullifier, TrackedNote { action, value })
                {
                    self.tree.forget(old.action.position)?;
                }
                related.push(position);
            } else if spent.is_some() {
                related.push(position);
            }
        }
        Ok(related)
    }

    fn check_root(&self, hex: &str) -> Result<(), CryptoError> {
        if self.tree.root().to_bytes() != parse_bytes::<32>(hex)? {
            return Err(invalid_scan());
        }
        Ok(())
    }

    fn summary(&self, include_nullifiers: bool) -> Result<Value, CryptoError> {
        let mut balance = 0u64;
        let mut notes = Vec::new();
        for (nf, tracked) in &self.notes {
            balance = balance
                .checked_add(tracked.value)
                .filter(|v| *v <= MAX_MONEY)
                .ok_or_else(invalid_scan)?;
            let mut item =
                json!({"position":tracked.action.position,"valueSats":tracked.value.to_string()});
            if include_nullifiers {
                item["nullifier"] = json!(hex::encode(nf));
            }
            notes.push((tracked.action.position, item));
        }
        notes.sort_unstable_by_key(|(pos, _)| *pos);
        Ok(
            json!({"confirmedSats":balance.to_string(),"notes":notes.into_iter().map(|(_, item)| item).collect::<Vec<_>>(),"usedIndices":self.used_indices}),
        )
    }

    fn witnesses(
        &self,
        positions: Option<&BTreeSet<u32>>,
    ) -> Result<Vec<NoteWitness>, CryptoError> {
        let mut result = Vec::new();
        for tracked in self
            .notes
            .values()
            .filter(|n| positions.is_none_or(|p| p.contains(&n.action.position)))
        {
            let path = self.tree.path(tracked.action.position)?;
            result.push(NoteWitness {
                action: tracked.action.expand(),
                path: path.map(|node| hex::encode(node.to_bytes())),
            });
        }
        if positions.is_some_and(|p| p.len() != result.len()) {
            return Err(invalid_scan());
        }
        Ok(result)
    }
}

pub(crate) fn open_witnesses(
    mnemonic: &str,
    passphrase: &str,
    root: &str,
    witnesses: Vec<NoteWitness>,
) -> Result<Snapshot, CryptoError> {
    let keys = viewing_keys(mnemonic, passphrase)?;
    let anchor = Option::from(Anchor::from_bytes(parse_bytes(root)?)).ok_or_else(invalid_scan)?;
    let mut positions = HashSet::new();
    let mut unspent = Vec::new();
    for witness in witnesses {
        let position = witness.action.position;
        if !positions.insert(position) {
            return Err(invalid_scan());
        }
        let (note, scope, _, _) =
            decrypt(&keys, &compact_action(&witness.action)?)?.ok_or_else(invalid_scan)?;
        let siblings = witness
            .path
            .iter()
            .map(|s| {
                Option::from(MerkleHashOrchard::from_bytes(&parse_bytes(s)?))
                    .ok_or_else(invalid_scan)
            })
            .collect::<Result<Vec<_>, _>>()?;
        let path =
            MerklePath::from_parts(position, siblings.try_into().map_err(|_| invalid_scan())?);
        if path.root(ExtractedNoteCommitment::from(note.commitment())) != anchor {
            return Err(invalid_scan());
        }
        unspent.push(OwnedNote {
            note,
            scope,
            position,
            path,
        });
    }
    Ok(Snapshot { anchor, unspent })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ScanBatch {
    start: u64,
    reset: bool,
    actions: Vec<Action>,
    expected_root: Option<String>,
    #[serde(default)]
    summarize: bool,
}

pub(crate) fn scan_batch(request: &str) -> Result<Value, CryptoError> {
    let batch: ScanBatch = parse_json(request)?;
    SESSION_KEYS.with(|keys| {
        SCAN_TREE.with(|slot| {
            let keys = keys.get().ok_or_else(|| {
                CryptoError::InvalidRequest("Orchard reader is not initialized".into())
            })?;
            let mut state = slot.borrow_mut();
            if batch.reset {
                *state = ScanTree::default();
            }
            if state.tree.size() != batch.start {
                return Err(invalid_scan());
            }
            let related = state.append(keys, batch.actions)?;
            if let Some(root) = &batch.expected_root {
                state.check_root(root)?;
            }
            let result = if batch.summarize {
                if batch.expected_root.is_none() {
                    return Err(invalid_scan());
                }
                Some(state.summary(true)?)
            } else {
                None
            };
            Ok(json!({"related":related, "result":result}))
        })
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WitnessRequest {
    expected_root: String,
    positions: BTreeSet<u32>,
}

pub(crate) fn get_witnesses(request: &str) -> Result<Value, CryptoError> {
    let req: WitnessRequest = parse_json(request)?;
    if req.positions.len() > 50 {
        return Err(invalid_scan());
    }
    SCAN_TREE.with(|slot| {
        let tree = slot.borrow();
        tree.check_root(&req.expected_root)?;
        Ok(json!(tree.witnesses(Some(&req.positions))?))
    })
}

// Single-call ABI used by existing clients for small snapshots.
fn read_snapshot(
    keys: &ViewingKeys,
    root: &str,
    actions: Vec<Action>,
) -> Result<ScanTree, CryptoError> {
    let mut tree = ScanTree::default();
    tree.append(keys, actions)?;
    tree.check_root(root)?;
    Ok(tree)
}

pub(crate) fn validate_snapshot(
    mnemonic: &str,
    passphrase: &str,
    root: &str,
    actions: Vec<Action>,
) -> Result<Snapshot, CryptoError> {
    let tree = read_snapshot(&viewing_keys(mnemonic, passphrase)?, root, actions)?;
    open_witnesses(mnemonic, passphrase, root, tree.witnesses(None)?)
}

pub(crate) fn scan_orchard_notes(request: &str) -> Result<Value, CryptoError> {
    let req: ScanRequest = parse_json(request)?;
    read_snapshot(
        &viewing_keys(&req.mnemonic, &req.bip39_passphrase)?,
        &req.expected_root,
        req.actions,
    )?
    .summary(false)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PreparedScan {
    #[serde(default)]
    include_nullifiers: bool,
    expected_root: String,
    actions: Vec<Action>,
}
pub(crate) fn scan_prepared(request: &str) -> Result<Value, CryptoError> {
    let req: PreparedScan = parse_json(request)?;
    SESSION_KEYS.with(|slot| {
        let keys = slot.get().ok_or_else(|| {
            CryptoError::InvalidRequest("Orchard reader is not initialized".into())
        })?;
        read_snapshot(keys, &req.expected_root, req.actions)?.summary(req.include_nullifiers)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use incrementalmerkletree::frontier::CommitmentTree;
    use orchard::{
        note::{NoteVersion, RandomSeed, Rho},
        note_encryption::OrchardNoteEncryption,
        value::NoteValue,
    };
    use zcash_note_encryption::Domain;

    fn payment(keys: &ViewingKeys, position: u32, nf: [u8; 32], value: u64) -> (Action, [u8; 32]) {
        let rho = Rho::from_bytes(&nf).unwrap();
        let seed = RandomSeed::from_bytes([position as u8; 32], &rho).unwrap();
        let note = Note::from_parts(
            keys[0].2.address_at(position),
            NoteValue::from_raw(value),
            rho,
            seed,
            NoteVersion::V2,
        )
        .unwrap();
        let encryptor = OrchardNoteEncryption::new(None, note, [0; 512]);
        let action = Action {
            position,
            nullifier: hex::encode(nf),
            cmx: hex::encode(ExtractedNoteCommitment::from(note.commitment()).to_bytes()),
            ephemeral_key: hex::encode(OrchardDomain::epk_bytes(encryptor.epk()).0),
            compact_ciphertext: hex::encode(&encryptor.encrypt_note_plaintext()[..52]),
        };
        (action, note.nullifier(&keys[0].1).to_bytes())
    }

    #[test]
    fn batched_scan_matches_individual_decryption_for_both_scopes() {
        let words = bip39::Mnemonic::from_entropy(&[9; 16]).unwrap().to_string();
        let mut keys = viewing_keys(&words, "").unwrap();
        let other = viewing_keys(&words, "other").unwrap();
        let mut actions = Vec::new();
        for i in 0..24 {
            if i % 4 == 1 {
                keys.reverse();
            }
            actions.push(
                payment(
                    if i % 4 == 2 { &other } else { &keys },
                    i,
                    [i as u8 + 1; 32],
                    if i % 4 == 3 { 0 } else { 42 },
                )
                .0,
            );
            if i % 4 == 1 {
                keys.reverse();
            }
        }
        let expected = actions
            .iter()
            .map(|a| decrypt(&keys, &compact_action(a).unwrap()).unwrap())
            .collect::<Vec<_>>();
        assert_eq!(expected.iter().flatten().count(), 12);
        assert_eq!(decrypt_batch(&keys, &actions).unwrap(), expected);
        actions[12].compact_ciphertext.clear();
        assert!(decrypt_batch(&keys, &actions).is_err());
    }

    #[test]
    fn spends_and_selected_paths_survive_multiple_scan_batches() {
        let words = bip39::Mnemonic::from_entropy(&[7; 16]).unwrap().to_string();
        let keys = viewing_keys(&words, "").unwrap();
        let (first, spend_first) = payment(&keys, 0, [1; 32], 25);
        let (second, _) = payment(&keys, 1, [2; 32], 50);
        let (third, _) = payment(&keys, 2, spend_first, 20);
        let mut tree = ScanTree::default();
        let mut reference = CommitmentTree::<MerkleHashOrchard, 32>::empty();
        for batch in [vec![first, second], vec![third]] {
            for action in &batch {
                reference
                    .append(
                        MerkleHashOrchard::from_bytes(&parse_bytes(&action.cmx).unwrap()).unwrap(),
                    )
                    .unwrap();
            }
            let positions = batch.iter().map(|a| a.position).collect::<Vec<_>>();
            assert_eq!(tree.append(&keys, batch).unwrap(), positions);
            tree.check_root(&hex::encode(reference.root().to_bytes()))
                .unwrap();
        }
        assert_eq!(tree.summary(false).unwrap()["confirmedSats"], "70");
        assert!(tree.witnesses(Some(&BTreeSet::from([0, 2]))).is_err());
        let root = hex::encode(reference.root().to_bytes());
        let select = || tree.witnesses(Some(&BTreeSet::from([1]))).unwrap();
        let snapshot = open_witnesses(&words, "", &root, select()).unwrap();
        assert_eq!(snapshot.unspent.len(), 1);
        assert_eq!(snapshot.unspent[0].position, 1);
        let mut invalid = select();
        invalid[0].path[0] = "00".repeat(32);
        assert!(open_witnesses(&words, "", &root, invalid).is_err());
        assert!(tree.check_root(&"00".repeat(32)).is_err());
    }
}
