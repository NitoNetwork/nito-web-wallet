use std::{cmp::Reverse, collections::BTreeMap, sync::OnceLock};

use bitcoin::{
    Script,
    hashes::{Hash, sha256d},
};
use orchard::{
    Address, Anchor, Proof,
    builder::{Builder, BundleType},
    bundle::{Authorized, Bundle, BundleVersion, Flags},
    circuit::{OrchardCircuitVersion, ProvingKey},
    keys::{FullViewingKey, Scope, SpendAuthorizingKey},
    value::NoteValue,
};
use rand_chacha::ChaCha20Rng;
use rand_core::SeedableRng;
use serde::Deserialize;
use serde_json::{Value, json};
use zeroize::Zeroizing;

use crate::{
    CryptoError, SensitiveString, fill_os_random,
    orchard_keys::branch_spending_key,
    orchard_scan::{
        Action, MAX_MONEY, NoteWitness, OwnedNote, open_witnesses, parse_bytes, validate_snapshot,
    },
    parse_json,
};

const BUNDLE_VERSION: BundleVersion = BundleVersion::orchard_v2();
const CIRCUIT_VERSION: OrchardCircuitVersion = OrchardCircuitVersion::FixedPostNu6_2;
const FLAGS: Flags = Flags::ENABLED;
const MAX_ACTIONS: usize = 50;
// Nito Core's NITO_PRIVATE_RBF_TX_VERSION signals replacement without a transparent input.
const TX_VERSION: i32 = 3;
const TX_PRIVATE_FLAG: u8 = 2;
const TX_PRIVATE_AUTH_FLAG: u8 = 4;
const BUNDLE_ENCODING_VERSION: i32 = 1;
const ACTION_ENCODING_VERSION: u8 = 1;
const LOCK_TIME: u32 = 0;
const WEIGHT_SCALE: usize = 4;
const MAX_STANDARD_TX_WEIGHT: usize = 400_000;
mod consolidation;
pub(crate) use consolidation::plan_consolidation;
const ORCHARD_VERIFY_BASE_VSIZE: usize = 5_000;
const ORCHARD_VERIFY_PER_ACTION_VSIZE: usize = 1_000;
const SIGHASH_DOMAIN: &[u8] = b"NitoPrivateOrchardSigHashV1";
const MAX_FEE_RATE: u64 = 10_000;
static PROVING_KEY: OnceLock<ProvingKey> = OnceLock::new();

pub(crate) fn proving_key() -> &'static ProvingKey {
    PROVING_KEY.get_or_init(|| {
        let pk = ProvingKey::build(CIRCUIT_VERSION);
        #[cfg(all(target_arch = "wasm32", target_os = "wasi"))]
        let _ = pk.prepare_proving();
        pk
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SpendRequest {
    #[serde(default)]
    consolidation: bool,
    #[serde(default)]
    excluded_positions: std::collections::BTreeSet<u32>,
    mnemonic: SensitiveString,
    #[serde(default)]
    bip39_passphrase: SensitiveString,
    expected_root: String,
    actions: Option<Vec<Action>>,
    witnesses: Option<Vec<NoteWitness>>,
    recipients: Vec<RecipientRequest>,
    fee_sats: Option<String>,
    fee_rate: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RecipientRequest {
    amount_sats: String,
    orchard_raw_hex: Option<String>,
    transparent_script_hex: Option<String>,
}

#[derive(Clone)]
enum Recipient {
    Orchard(Address),
    Transparent(Vec<u8>),
}

fn parse_outputs(
    requests: Vec<RecipientRequest>,
    max_index: Option<usize>,
) -> Result<Vec<(Recipient, u64)>, CryptoError> {
    if requests.is_empty() || requests.len() > 20 || max_index.is_some_and(|i| i >= requests.len())
    {
        return Err(invalid("Invalid Orchard recipient count"));
    }
    requests
        .into_iter()
        .enumerate()
        .map(|(index, request)| {
            let is_max = max_index == Some(index);
            let amount = if is_max {
                0
            } else {
                parse_money(&request.amount_sats)?
            };
            let recipient = Recipient::parse(request)?;
            if !is_max && amount < recipient.minimum_amount() {
                return Err(invalid(
                    "Orchard transparent recipient amount is below the dust threshold",
                ));
            }
            Ok((recipient, amount))
        })
        .collect()
}

#[derive(Clone, Copy)]
enum Fee {
    Absolute(u64),
    // Integer nitoshi per 1000 vB, to avoid rounding through floating-point.
    Rate(u64),
}

impl Fee {
    fn for_vsize(self, virtual_size: usize) -> u64 {
        match self {
            Self::Rate(rate) => (virtual_size as u64 * rate).div_ceil(1000),
            Self::Absolute(value) => value,
        }
    }
}

struct Spend<N = OwnedNote> {
    outputs: Vec<(Recipient, u64)>,
    fee: u64,
    input_value: u64,
    change: u64,
    notes: Vec<N>,
    action_count: usize,
    virtual_size: usize,
}

fn invalid(message: &str) -> CryptoError {
    CryptoError::InvalidRequest(message.into())
}

fn build_error(message: &str) -> CryptoError {
    CryptoError::Crypto(message.into())
}

fn parse_money(text: &str) -> Result<u64, CryptoError> {
    if text.is_empty() || text.len() > 18 || !text.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(invalid("Invalid Orchard amount or fee"));
    }
    text.parse::<u64>()
        .ok()
        .filter(|value| *value > 0 && *value <= MAX_MONEY)
        .ok_or_else(|| invalid("Orchard amount or fee out of range"))
}

fn parse_fee_rate(text: &str) -> Result<u64, CryptoError> {
    let (whole, fractional) = text.split_once('.').unwrap_or((text, ""));
    if whole.is_empty()
        || whole.len() > 5
        || fractional.len() > 3
        || text.ends_with('.')
        || !whole
            .bytes()
            .chain(fractional.bytes())
            .all(|byte| byte.is_ascii_digit())
    {
        return Err(invalid("Invalid Orchard fee rate"));
    }
    let whole = whole
        .parse::<u64>()
        .map_err(|_| invalid("Invalid Orchard fee rate"))?;
    let fractional_units = fractional
        .bytes()
        .enumerate()
        .map(|(index, digit)| u64::from(digit - b'0') * 10_u64.pow(2 - index as u32))
        .sum::<u64>();
    let rate = whole * 1000 + fractional_units;
    if !(1000..=MAX_FEE_RATE * 1000).contains(&rate) {
        return Err(invalid("Orchard fee rate out of range"));
    }
    Ok(rate)
}

impl Recipient {
    fn parse(request: RecipientRequest) -> Result<Self, CryptoError> {
        match (request.orchard_raw_hex, request.transparent_script_hex) {
            (Some(orchard), None) => {
                let bytes = parse_bytes::<43>(&orchard)
                    .map_err(|_| invalid("Invalid Orchard recipient"))?;
                Option::from(Address::from_raw_address_bytes(&bytes))
                    .map(Self::Orchard)
                    .ok_or_else(|| invalid("Invalid Orchard recipient"))
            }
            (None, Some(script_hex)) => {
                if script_hex.len() > 68 {
                    return Err(invalid("Invalid Orchard transparent recipient script"));
                }
                let bytes = hex::decode(script_hex)
                    .map_err(|_| invalid("Invalid Orchard transparent recipient script"))?;
                let script = Script::from_bytes(&bytes);
                if !(script.is_p2pkh()
                    || script.is_p2sh()
                    || script.is_p2wpkh()
                    || script.is_p2wsh()
                    || script.is_p2tr())
                {
                    return Err(invalid("Unsupported Orchard transparent recipient script"));
                }
                Ok(Self::Transparent(bytes))
            }
            _ => Err(invalid("Specify exactly one Orchard recipient")),
        }
    }

    fn minimum_amount(&self) -> u64 {
        match self {
            Self::Orchard(_) => 1,
            Self::Transparent(script) => Script::from_bytes(script).minimal_non_dust().to_sat(),
        }
    }

    fn serialized_output_size(&self) -> usize {
        match self {
            Self::Orchard(_) => 0,
            Self::Transparent(script) => 8 + 1 + script.len(),
        }
    }
}

// Nito Core charges the larger of the serialized vsize and the Orchard
// verification cost. Counts fit one CompactSize byte at the action limit.
struct TransactionSize {
    bytes: usize,
    weight: usize,
    fee_vsize: usize,
}

fn transaction_sizes(transparent_output_bytes: usize, action_count: usize) -> TransactionSize {
    const HEADER_AND_LOCKTIME_BYTES: usize = 4 + 1 + 1 + 1 + 1 + 4;
    const BUNDLE_EFFECT_HEADER_BYTES: usize = 4 + 1 + 32 + 8 + 1;
    const ACTION_EFFECT_BYTES: usize = 1 + 4 * 32 + (1 + 32) + (3 + 580) + (1 + 80);
    const ENCODED_SIGNATURE_BYTES: usize = 1 + 64;
    let stripped_size = HEADER_AND_LOCKTIME_BYTES
        + transparent_output_bytes
        + BUNDLE_EFFECT_HEADER_BYTES
        + action_count * ACTION_EFFECT_BYTES;
    let proof_size = Proof::expected_proof_size(action_count);
    let auth_size = 1
        + action_count * ENCODED_SIGNATURE_BYTES
        + bitcoin::VarInt(proof_size as u64).size()
        + proof_size
        + ENCODED_SIGNATURE_BYTES;
    let weight = stripped_size * WEIGHT_SCALE + auth_size;
    let serialized_vsize = weight.div_ceil(WEIGHT_SCALE);
    let virtual_size = serialized_vsize
        .max(ORCHARD_VERIFY_BASE_VSIZE + action_count * ORCHARD_VERIFY_PER_ACTION_VSIZE);
    TransactionSize {
        bytes: stripped_size + auth_size,
        weight,
        fee_vsize: virtual_size,
    }
}

fn select_notes<N>(
    mut notes: Vec<N>,
    describe: impl Fn(&N) -> (u64, u32),
    mut outputs: Vec<(Recipient, u64)>,
    fee: Fee,
    max_index: Option<usize>,
) -> Result<Spend<N>, CryptoError> {
    notes.sort_unstable_by_key(|note| {
        let (value, position) = describe(note);
        (Reverse(value), position)
    });
    let mut amount = outputs.iter().try_fold(0u64, |sum, (_, value)| {
        sum.checked_add(*value)
            .filter(|n| *n <= MAX_MONEY)
            .ok_or_else(|| invalid("Invalid Orchard payment total"))
    })?;
    let private_count = outputs
        .iter()
        .filter(|(dest, _)| matches!(dest, Recipient::Orchard(_)))
        .count();
    let output_bytes = outputs
        .iter()
        .map(|(dest, _)| dest.serialized_output_size())
        .sum();
    let layout = |inputs, change: bool| {
        let actions = BundleType::DEFAULT
            .num_actions(FLAGS, inputs, private_count + usize::from(change))
            .map_err(|_| build_error("Orchard action count could not be calculated"))?;
        Ok::<_, CryptoError>((actions, transaction_sizes(output_bytes, actions)))
    };
    if let Some(target) = max_index {
        // At higher rates an extra note can cost more to spend than it contributes.
        let mut total = 0;
        let mut maximum = 0;
        for (index, note) in notes.iter().take(MAX_ACTIONS).enumerate() {
            let (actions, size) = layout(index + 1, false)?;
            if actions > MAX_ACTIONS || size.weight > MAX_STANDARD_TX_WEIGHT {
                break;
            }
            total += describe(note).0;
            maximum = maximum.max(total.saturating_sub(amount + fee.for_vsize(size.fee_vsize)));
        }
        if maximum < outputs[target].0.minimum_amount() {
            return Err(CryptoError::InsufficientFunds);
        }
        outputs[target].1 = maximum;
        amount += maximum;
    }
    let mut input_value = 0;
    for (index, owned) in notes.iter().take(MAX_ACTIONS).enumerate() {
        input_value += describe(owned).0;
        let count = index + 1;
        if input_value <= amount {
            continue;
        }
        for has_change in [false, true] {
            let (action_count, size) = layout(count, has_change)?;
            let virtual_size = size.fee_vsize;
            let fee = fee.for_vsize(virtual_size);
            let Some(change) = input_value.checked_sub(amount + fee) else {
                continue;
            };
            if has_change != (change > 0) {
                continue;
            }
            if action_count > MAX_ACTIONS || size.weight > MAX_STANDARD_TX_WEIGHT {
                continue;
            }
            if !(virtual_size as u64..=virtual_size as u64 * MAX_FEE_RATE).contains(&fee) {
                return Err(invalid("Orchard fee is outside its permitted range"));
            }
            notes.truncate(count);
            return Ok(Spend {
                outputs,
                fee,
                input_value,
                change,
                notes,
                action_count,
                virtual_size,
            });
        }
    }
    Err(CryptoError::InsufficientFunds)
}

fn owned_value(note: &OwnedNote) -> (u64, u32) {
    (note.note.value().inner(), note.position)
}

fn quote<N>(spend: &Spend<N>, position: impl Fn(&N) -> u32) -> Value {
    json!({
        "feeSats": spend.fee.to_string(),
        "virtualSize": spend.virtual_size,
        "spentPositions": spend.notes.iter().map(position).collect::<Vec<_>>(),
        "spentValueSats": spend.input_value.to_string(),
    })
}

pub(crate) fn quote_orchard_spend(request: &str) -> Result<Value, CryptoError> {
    let request: SpendRequest = parse_json(request)?;
    let fee = match (request.fee_rate.as_deref(), request.fee_sats) {
        (Some(rate), None) => Fee::Rate(parse_fee_rate(rate)?),
        _ => return Err(invalid("An Orchard quote requires a fee rate")),
    };
    let outputs = parse_outputs(request.recipients, None)?;
    let snapshot = match (request.actions, request.witnesses) {
        (Some(actions), None) => validate_snapshot(
            &request.mnemonic,
            &request.bip39_passphrase,
            &request.expected_root,
            actions,
        )?,
        (None, Some(witnesses)) if witnesses.len() <= MAX_ACTIONS => open_witnesses(
            &request.mnemonic,
            &request.bip39_passphrase,
            &request.expected_root,
            witnesses,
        )?,
        _ => return Err(invalid("Invalid Orchard spending witnesses")),
    };
    let mut snapshot = snapshot;
    snapshot
        .unspent
        .retain(|n| !request.excluded_positions.contains(&n.position));
    Ok(quote(
        &select_notes(snapshot.unspent, owned_value, outputs, fee, None)?,
        |n| n.position,
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ScannedNote {
    position: u32,
    value_sats: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ScannedQuote {
    max_recipient_index: Option<usize>,
    notes: Vec<ScannedNote>,
    recipients: Vec<RecipientRequest>,
    fee_rate: String,
}

pub(crate) fn quote_scanned_notes(request: &str) -> Result<Value, CryptoError> {
    let request: ScannedQuote = parse_json(request)?;
    let max_index = request.max_recipient_index;
    let outputs = parse_outputs(request.recipients, max_index)?;
    let fee = Fee::Rate(parse_fee_rate(&request.fee_rate)?);
    let notes = scanned_values(request.notes)?;
    let spend = select_notes(notes, |n| *n, outputs, fee, max_index)?;
    let mut result = quote(&spend, |n| n.1);
    if let Some(index) = max_index {
        result["maxAmountSats"] = json!(spend.outputs[index].1.to_string());
    }
    Ok(result)
}

fn scanned_values(input: Vec<ScannedNote>) -> Result<Vec<(u64, u32)>, CryptoError> {
    let mut notes = Vec::with_capacity(input.len());
    let mut positions = std::collections::BTreeSet::new();
    let mut total = 0u64;
    for note in input {
        if !positions.insert(note.position) {
            return Err(invalid("Duplicate Orchard note position"));
        }
        let value = parse_money(&note.value_sats)?;
        total = total
            .checked_add(value)
            .filter(|v| *v <= MAX_MONEY)
            .ok_or_else(|| invalid("Invalid Orchard note total"))?;
        notes.push((value, note.position));
    }
    Ok(notes)
}

fn change_address(notes: &[OwnedNote]) -> Option<Address> {
    // Match Core's dominant selected recipient and deterministic tie break.
    let mut recipients = BTreeMap::new();
    for owned in notes {
        let address = owned.note.recipient();
        let value = owned.note.value().inner();
        let (total, largest, position, _) = recipients
            .entry(address.to_raw_address_bytes())
            .or_insert((0_u64, 0_u64, u32::MAX, address));
        *total += value;
        if (value, Reverse(owned.position)) > (*largest, Reverse(*position)) {
            *largest = value;
            *position = owned.position;
        }
    }
    recipients
        .into_values()
        .max_by_key(|(total, largest, position, _)| (*total, *largest, Reverse(*position)))
        .map(|(_, _, _, address)| address)
}

fn write_compact_size(buffer: &mut Vec<u8>, count: usize) {
    use bitcoin::consensus::Encodable;
    bitcoin::VarInt(count as u64)
        .consensus_encode(buffer)
        .expect("writing to a Vec cannot fail");
}

fn write_vector(buffer: &mut Vec<u8>, bytes: &[u8]) {
    write_compact_size(buffer, bytes.len());
    buffer.extend_from_slice(bytes);
}

fn write_effects<A: orchard::bundle::Authorization>(
    spend: &Spend,
    bundle: &Bundle<A, i64>,
) -> Vec<u8> {
    let mut bytes = Vec::new();
    bytes.extend_from_slice(&TX_VERSION.to_le_bytes());
    bytes.extend_from_slice(&[0, TX_PRIVATE_FLAG, 0]);
    let transparent = spend.outputs.iter().filter_map(|(dest, value)| match dest {
        Recipient::Transparent(script) => Some((script, value)),
        Recipient::Orchard(_) => None,
    });
    write_compact_size(&mut bytes, transparent.clone().count());
    for (script, value) in transparent {
        bytes.extend_from_slice(&value.to_le_bytes());
        write_vector(&mut bytes, script);
    }
    write_bundle_effects(&mut bytes, bundle);
    bytes
}

fn write_bundle_effects<A: orchard::bundle::Authorization>(
    bytes: &mut Vec<u8>,
    bundle: &Bundle<A, i64>,
) {
    bytes.extend_from_slice(&BUNDLE_ENCODING_VERSION.to_le_bytes());
    bytes.push(
        bundle
            .flags()
            .to_byte(BUNDLE_VERSION)
            .expect("Orchard V2 supports the selected flags"),
    );
    bytes.extend_from_slice(&bundle.anchor().to_bytes());
    bytes.extend_from_slice(&bundle.value_balance().to_le_bytes());
    write_compact_size(bytes, bundle.actions().len());
    for action in bundle.actions() {
        bytes.push(ACTION_ENCODING_VERSION);
        bytes.extend_from_slice(&action.cv_net().to_bytes());
        bytes.extend_from_slice(&action.nullifier().to_bytes());
        bytes.extend_from_slice(&<[u8; 32]>::from(action.rk()));
        bytes.extend_from_slice(&action.cmx().to_bytes());
        let encrypted = action.encrypted_note();
        write_vector(bytes, &encrypted.epk_bytes);
        write_vector(bytes, &encrypted.enc_ciphertext);
        write_vector(bytes, &encrypted.out_ciphertext);
    }
}

fn write_authorization(bytes: &mut Vec<u8>, bundle: &Bundle<Authorized, i64>) {
    write_compact_size(bytes, bundle.actions().len());
    for action in bundle.actions() {
        write_vector(bytes, &<[u8; 64]>::from(action.authorization()));
    }
    write_vector(bytes, bundle.authorization().proof().as_ref());
    write_vector(
        bytes,
        &<[u8; 64]>::from(bundle.authorization().binding_signature()),
    );
}

fn build_transaction(
    spend: &Spend,
    anchor: Anchor,
    mnemonic: &str,
    passphrase: &str,
) -> Result<(String, String), CryptoError> {
    let mut builder = Builder::new(BundleType::DEFAULT, BUNDLE_VERSION, FLAGS, anchor)
        .map_err(|_| build_error("Orchard transaction builder initialization failed"))?;
    let mut keys = Vec::new();
    for owned in &spend.notes {
        let fvk = match keys.iter().find(|(scope, _, _)| *scope == owned.scope) {
            Some((_, viewing_key, _)) => FullViewingKey::clone(viewing_key),
            None => {
                let spending_key =
                    branch_spending_key(mnemonic, passphrase, owned.scope == Scope::Internal)?;
                let fvk = FullViewingKey::from(&spending_key);
                keys.push((
                    owned.scope,
                    fvk.clone(),
                    SpendAuthorizingKey::from(&spending_key),
                ));
                fvk
            }
        };
        // open_witnesses verified the path. The Orchard builder also checks its anchor.
        builder
            .add_spend(fvk, owned.note, owned.path.clone())
            .map_err(|_| build_error("Confirmed Orchard note could not be added"))?;
    }

    let (_, sender, _) = keys
        .first()
        .ok_or_else(|| build_error("Missing Orchard sender key"))?;
    let mut transparent_output = 0;
    for (dest, value) in &spend.outputs {
        match dest {
            Recipient::Orchard(address) => {
                builder
                    .add_output(
                        Some(sender.to_ovk(Scope::External)),
                        *address,
                        NoteValue::from_raw(*value),
                        [0; 512],
                    )
                    .map_err(|_| build_error("Orchard recipient could not be added"))?;
            }
            Recipient::Transparent(_) => transparent_output += value,
        }
    }
    if spend.change > 0 {
        let address = change_address(&spend.notes)
            .ok_or_else(|| build_error("Missing Orchard change address"))?;
        builder
            .add_output(
                Some(sender.to_ovk(Scope::Internal)),
                address,
                NoteValue::from_raw(spend.change),
                [0; 512],
            )
            .map_err(|_| build_error("Orchard change could not be added"))?;
    }

    let mut seed = Zeroizing::new([0; 32]);
    fill_os_random(seed.as_mut())?;
    let mut rng = ChaCha20Rng::from_seed(*seed);
    drop(seed);
    let (bundle, _) = builder
        .build::<i64>(&mut rng)
        .map_err(|_| build_error("Orchard transaction effects could not be built"))?
        .ok_or_else(|| build_error("Orchard transaction has no actions"))?;
    if bundle.actions().len() != spend.action_count
        || *bundle.value_balance() != (transparent_output + spend.fee) as i64
    {
        return Err(build_error(
            "Orchard transaction effects differ from the reviewed amount and fee",
        ));
    }
    let mut effects = write_effects(spend, &bundle);
    effects.extend_from_slice(&LOCK_TIME.to_le_bytes());
    let txid = sha256d::Hash::hash(&effects).to_string();
    let mut sighash_preimage = Vec::new();
    write_vector(&mut sighash_preimage, SIGHASH_DOMAIN);
    sighash_preimage.extend_from_slice(&effects);
    let sighash = sha256d::Hash::hash(&sighash_preimage).to_byte_array();
    let spend_auth_keys: Vec<_> = keys.into_iter().map(|(_, _, key)| key).collect();
    #[cfg(all(target_arch = "wasm32", feature = "proof-progress", target_os = "wasi"))]
    zakura_halo2::plonk::observe_proof_stages(report_proof_progress);
    #[cfg(all(
        target_arch = "wasm32",
        feature = "proof-progress",
        not(target_os = "wasi")
    ))]
    orchard::circuit::observe_proof_encoding(report_proof_progress);
    let proven = bundle
        .create_proof(proving_key(), &mut rng)
        .map_err(|_| build_error("Orchard proof could not be created"))?;
    #[cfg(all(target_arch = "wasm32", feature = "proof-progress", target_os = "wasi"))]
    report_proof_progress(100);
    let authorized = proven
        .apply_signatures(&mut rng, sighash, &spend_auth_keys)
        .map_err(|_| build_error("Orchard transaction could not be signed"))?;
    if authorized.authorization().proof().as_ref().len()
        != Proof::expected_proof_size(spend.action_count)
    {
        return Err(build_error(
            "Orchard proof length does not match the consensus encoding",
        ));
    }
    effects.truncate(effects.len() - LOCK_TIME.to_le_bytes().len());
    effects[TX_VERSION.to_le_bytes().len() + 1] |= TX_PRIVATE_AUTH_FLAG;
    write_authorization(&mut effects, &authorized);
    effects.extend_from_slice(&LOCK_TIME.to_le_bytes());
    let size = transaction_sizes(
        spend
            .outputs
            .iter()
            .map(|(dest, _)| dest.serialized_output_size())
            .sum(),
        spend.action_count,
    );
    if effects.len() != size.bytes || size.weight > MAX_STANDARD_TX_WEIGHT {
        return Err(build_error(
            "Serialized Orchard payment differs from its quoted size",
        ));
    }
    Ok((hex::encode(effects), txid))
}

#[cfg(all(target_arch = "wasm32", feature = "proof-progress"))]
fn report_proof_progress(percent: u32) {
    #[link(wasm_import_module = "nito_crypto")]
    unsafe extern "C" {
        fn proof_progress(percent: u32);
    }
    // The local worker receives only a percentage, never any proof or witness data.
    unsafe { proof_progress(percent) };
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ShieldRequest {
    expected_root: String,
    fee_sats: String,
    recipients: Vec<ShieldRecipient>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ShieldRecipient {
    orchard_raw_hex: String,
    amount_sats: String,
}

pub(crate) struct ShieldBundle {
    pub effects: Vec<u8>,
    pub authorization: Vec<u8>,
}

pub(crate) fn build_shield(
    request: ShieldRequest,
    tx: &bitcoin::Transaction,
    prevouts: &[bitcoin::TxOut],
) -> Result<ShieldBundle, CryptoError> {
    use bitcoin::consensus::serialize;
    if tx.input.is_empty() || request.recipients.is_empty() || request.recipients.len() > 20 {
        return Err(invalid("Invalid shielding input or recipient count"));
    }
    let anchor = Option::<Anchor>::from(Anchor::from_bytes(parse_bytes(&request.expected_root)?))
        .ok_or_else(|| invalid("Invalid Orchard anchor"))?;
    let mut builder = Builder::new(BundleType::DEFAULT, BUNDLE_VERSION, FLAGS, anchor)
        .map_err(|_| build_error("Orchard shielding builder initialization failed"))?;
    let mut shielded = 0u64;
    for recipient in request.recipients {
        let amount = parse_money(&recipient.amount_sats)?;
        let address = Option::<Address>::from(Address::from_raw_address_bytes(&parse_bytes(
            &recipient.orchard_raw_hex,
        )?))
        .ok_or_else(|| invalid("Invalid Orchard recipient"))?;
        shielded = shielded
            .checked_add(amount)
            .filter(|sum| *sum <= MAX_MONEY)
            .ok_or_else(|| invalid("Shielding total out of range"))?;
        builder
            .add_output(None, address, NoteValue::from_raw(amount), [0; 512])
            .map_err(|_| build_error("Could not add Orchard output"))?;
    }
    let total = |outputs: &[bitcoin::TxOut]| {
        outputs.iter().try_fold(0u64, |sum, output| {
            sum.checked_add(output.value.to_sat())
                .filter(|value| *value <= MAX_MONEY)
                .ok_or_else(|| invalid("Transparent total out of range"))
        })
    };
    if total(prevouts)?
        .checked_sub(total(&tx.output)?)
        .and_then(|v| v.checked_sub(shielded))
        != Some(parse_money(&request.fee_sats)?)
    {
        return Err(invalid("Shielding fee differs from reviewed fee"));
    }
    let mut seed = Zeroizing::new([0; 32]);
    fill_os_random(seed.as_mut())?;
    let mut rng = ChaCha20Rng::from_seed(*seed);
    let (bundle, _) = builder
        .build::<i64>(&mut rng)
        .map_err(|_| build_error("Could not build shielding effects"))?
        .ok_or_else(|| build_error("Missing shielding bundle"))?;
    if *bundle.value_balance() != -(shielded as i64) {
        return Err(build_error("Incorrect shielding value balance"));
    }
    let mut effects = Vec::new();
    write_bundle_effects(&mut effects, &bundle);
    let mut preimage = Vec::new();
    write_vector(&mut preimage, SIGHASH_DOMAIN);
    preimage.extend(serialize(&tx.version));
    preimage.extend([0, TX_PRIVATE_FLAG]);
    preimage.extend(serialize(&tx.input));
    preimage.extend(serialize(&tx.output));
    preimage.extend(&effects);
    preimage.extend(serialize(&tx.lock_time));
    let digest = sha256d::Hash::hash(&preimage).to_byte_array();
    let authorized = bundle
        .create_proof(proving_key(), &mut rng)
        .map_err(|_| build_error("Could not create shielding proof"))?
        .apply_signatures(&mut rng, digest, &[])
        .map_err(|_| build_error("Could not authorize shielding bundle"))?;
    let mut authorization = Vec::new();
    write_authorization(&mut authorization, &authorized);
    Ok(ShieldBundle {
        effects,
        authorization,
    })
}

pub(crate) fn build_orchard_spend(request: &str) -> Result<Value, CryptoError> {
    let request: SpendRequest = parse_json(request)?;
    let reviewed_fee = parse_money(
        request
            .fee_sats
            .as_deref()
            .ok_or_else(|| invalid("Missing reviewed fee"))?,
    )?;
    let fee = match request.fee_rate.as_deref() {
        Some(rate) => Fee::Rate(parse_fee_rate(rate)?),
        None => Fee::Absolute(reviewed_fee),
    };
    let outputs = parse_outputs(request.recipients, None)?;
    let snapshot = match (request.actions, request.witnesses) {
        (Some(actions), None) => validate_snapshot(
            &request.mnemonic,
            &request.bip39_passphrase,
            &request.expected_root,
            actions,
        )?,
        (None, Some(witnesses)) if witnesses.len() <= MAX_ACTIONS => open_witnesses(
            &request.mnemonic,
            &request.bip39_passphrase,
            &request.expected_root,
            witnesses,
        )?,
        _ => return Err(invalid("Invalid Orchard spending witnesses")),
    };
    let mut snapshot = snapshot;
    snapshot
        .unspent
        .retain(|n| !request.excluded_positions.contains(&n.position));
    let input_count = snapshot.unspent.len();
    let spend = if request.consolidation {
        let view = FullViewingKey::from(&branch_spending_key(
            &request.mnemonic,
            &request.bip39_passphrase,
            true,
        )?);
        let address = view.address_at(0u32, Scope::Internal);
        let size = transaction_sizes(0, input_count);
        if !(2..=MAX_ACTIONS).contains(&input_count)
            || !matches!(outputs.as_slice(), [(Recipient::Orchard(dest), _)] if *dest == address)
            || !matches!(fee, Fee::Rate(_))
            || reviewed_fee != fee.for_vsize(size.fee_vsize)
        {
            return Err(invalid("Invalid Orchard consolidation terms"));
        }
        let spend = select_notes(
            snapshot.unspent,
            owned_value,
            outputs,
            Fee::Absolute(reviewed_fee),
            None,
        )?;
        if spend.notes.len() != input_count || spend.change != 0 {
            return Err(invalid(
                "Orchard consolidation must sweep the reviewed notes",
            ));
        }
        spend
    } else {
        select_notes(snapshot.unspent, owned_value, outputs, fee, None)?
    };
    if spend.fee != reviewed_fee {
        return Err(invalid("Orchard fee changed after review"));
    }
    let (raw, txid) = build_transaction(
        &spend,
        snapshot.anchor,
        &request.mnemonic,
        &request.bip39_passphrase,
    )?;
    let mut result = quote(&spend, |n| n.position);
    result["rawTransactionHex"] = Value::String(raw);
    result["txid"] = Value::String(txid);
    Ok(result)
}

#[cfg(test)]
mod tests {
    use incrementalmerkletree::{frontier::CommitmentTree, witness::IncrementalWitness};
    use orchard::tree::MerkleHashOrchard;

    use super::*;

    #[test]
    fn computes_fee_rates_as_integer_nitoshi_per_thousand_vbytes() {
        assert_eq!(parse_fee_rate("2").unwrap(), 2_000);
        assert_eq!(parse_fee_rate("2.037").unwrap(), 2_037);
        assert_eq!(parse_fee_rate("2.3").unwrap(), 2_300);
        for invalid in ["2.", "1e3", " 2", "0.999", "2.0001", "10000.001"] {
            assert!(parse_fee_rate(invalid).is_err());
        }
    }

    #[test]
    fn distinguishes_standard_weight_from_serialized_bytes_and_fee_vsize() {
        let bytes = Recipient::Transparent(vec![0; 34]).serialized_output_size();
        assert_eq!(transaction_sizes(bytes, 2).bytes, 9_216);
        assert_eq!(transaction_sizes(bytes, 2).fee_vsize, 7_000);
        assert_eq!(transaction_sizes(0, 50).weight, 285_073);
        assert_eq!(transaction_sizes(0, 50).bytes, 160_999);
    }

    #[test]
    fn reconstructs_each_witness_in_an_incomplete_commitment_tree() {
        let commitments = [
            "b43430f0e71c474d6c726b42db15703681756851ca7e8662d582ba243b4cd33d",
            "459b42532e05389fb734d9cdc1c88e6822566d7c0877a51daaa79332bc37a303",
            "4d88597dd68c3af6ab53196056ef71d02406c9e4524cc13dd62769525df16e24",
        ]
        .map(|hex| parse_bytes::<32>(hex).unwrap());
        let leaves =
            commitments.map(|bytes| Option::from(MerkleHashOrchard::from_bytes(&bytes)).unwrap());
        let mut tree = CommitmentTree::<MerkleHashOrchard, 32>::empty();
        let mut witnesses: Vec<IncrementalWitness<MerkleHashOrchard, 32>> = Vec::new();
        for leaf in leaves {
            for w in &mut witnesses {
                w.append(leaf).unwrap();
            }
            tree.append(leaf).unwrap();
            witnesses.push(IncrementalWitness::from_tree(tree.clone()).unwrap());
        }
        for (i, w) in witnesses.iter().enumerate() {
            assert_eq!(w.path().unwrap().root(leaves[i]), tree.root());
        }
    }
}
