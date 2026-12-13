//! Private transport between the reader and its dedicated local workers.
//! No worker receives signing material. The coordinator alone owns the tree.
use super::*;

const ACTION: usize = 148;
const MATCH: usize = 49;
const MAX_BATCH: usize = 512;

fn fixed<const N: usize>(bytes: &[u8]) -> Result<[u8; N], CryptoError> {
    bytes.try_into().map_err(|_| invalid_scan())
}

fn unpack(start: u64, bytes: &[u8]) -> Result<Vec<PackedAction>, CryptoError> {
    if !bytes.len().is_multiple_of(ACTION)
        || bytes.len() / ACTION > MAX_BATCH
        || start > 1u64 << 32
        || start + (bytes.len() / ACTION) as u64 > 1u64 << 32
    {
        return Err(invalid_scan());
    }
    bytes
        .chunks_exact(ACTION)
        .enumerate()
        .map(|(i, b)| {
            Ok(PackedAction {
                position: (start + i as u64) as u32,
                nf: fixed(&b[..32])?,
                cmx: fixed(&b[32..64])?,
                epk: fixed(&b[64..96])?,
                ciphertext: fixed(&b[96..])?,
            })
        })
        .collect()
}

// The two scoped viewing keys are moved only between isolated crypto workers.
// They never enter the wallet command protocol or a network message.
fn initialize(bytes: &[u8]) -> Result<(), CryptoError> {
    if bytes.len() != 192 {
        return Err(invalid_scan());
    }
    let keys = [Scope::External, Scope::Internal]
        .into_iter()
        .zip(bytes.chunks_exact(96))
        .map(|(scope, b)| {
            let viewing = FullViewingKey::from_bytes(b.try_into().map_err(|_| invalid_scan())?)
                .ok_or_else(invalid_scan)?;
            let incoming = viewing.to_ivk(scope);
            let prepared = incoming.prepare();
            Ok((scope, viewing, incoming, prepared))
        })
        .collect::<Result<ViewingKeys, CryptoError>>()?;
    SESSION_KEYS.with(|slot| slot.set(keys).map_err(|_| invalid_scan()))
}

fn trial(keys: &ViewingKeys, start: u64, bytes: &mut [u8]) -> Result<(), CryptoError> {
    let actions = unpack(start, bytes)?;
    let notes = decrypt_packed(keys, &actions)?;
    for (i, note) in notes.into_iter().enumerate() {
        let out = &mut bytes[i * MATCH..(i + 1) * MATCH];
        out.fill(0);
        out[..4].copy_from_slice(&actions[i].position.to_le_bytes());
        if let Some((note, _, nf, index)) = note {
            out[4] = if index.is_some() { 2 } else { 1 };
            out[5..13].copy_from_slice(&note.value().inner().to_le_bytes());
            out[13..45].copy_from_slice(&nf);
            out[45..49].copy_from_slice(&index.unwrap_or_default().to_le_bytes());
        }
    }
    Ok(())
}

fn matches(bytes: &[u8], actions: &[PackedAction]) -> Result<Vec<Option<Receipt>>, CryptoError> {
    if bytes.len() != actions.len() * MATCH {
        return Err(invalid_scan());
    }
    bytes
        .chunks_exact(MATCH)
        .zip(actions)
        .map(|(b, action)| {
            if u32::from_le_bytes(fixed(&b[..4])?) != action.position {
                return Err(invalid_scan());
            }
            if b[4] == 0 && b[5..].iter().all(|&x| x == 0) {
                return Ok(None);
            }
            let value = u64::from_le_bytes(fixed(&b[5..13])?);
            let nullifier = fixed(&b[13..45])?;
            let index = u32::from_le_bytes(fixed(&b[45..49])?);
            if !(1..=MAX_MONEY).contains(&value)
                || !matches!(b[4], 1 | 2)
                || (b[4] == 1 && index != 0)
                || !bool::from(Nullifier::from_bytes(&nullifier).is_some())
            {
                return Err(invalid_scan());
            }
            Ok(Some(Receipt {
                value,
                nullifier,
                index: (b[4] == 2).then_some(index),
            }))
        })
        .collect()
}

// Header: flags, starting tree size (u64 LE), optional root. Public action
// records precede any locally computed results. No caller-supplied matches
// are accepted by the wallet's message dispatcher.
fn scan(bytes: &[u8]) -> Result<Value, CryptoError> {
    if bytes.len() < 9 || bytes[0] & !15 != 0 {
        return Err(invalid_scan());
    }
    let start = u64::from_le_bytes(fixed(&bytes[1..9])?);
    let reset = bytes[0] & 1 != 0;
    let summarize = bytes[0] & 4 != 0;
    let parallel = bytes[0] & 8 != 0;
    let (root, records) = if bytes[0] & 2 != 0 {
        if bytes.len() < 41 {
            return Err(invalid_scan());
        }
        (Some(fixed::<32>(&bytes[9..41])?), &bytes[41..])
    } else {
        (None, &bytes[9..])
    };
    let stride = if parallel { ACTION + MATCH } else { ACTION };
    if (summarize && root.is_none())
        || (reset && start != 0)
        || !records.len().is_multiple_of(stride)
    {
        return Err(invalid_scan());
    }
    let (data, results) = records.split_at(records.len() / stride * ACTION);
    let actions = unpack(start, data)?;
    SESSION_KEYS.with(|keys| {
        let keys = keys.get().ok_or_else(invalid_scan)?;
        let decrypted = if parallel {
            matches(results, &actions)?
        } else {
            decrypt_packed(keys, &actions)?
                .into_iter()
                .map(|note| note.map(Receipt::from))
                .collect()
        };
        SCAN_TREE.with(|slot| {
            let mut state = slot.borrow_mut();
            if reset {
                *state = ScanTree::default();
            }
            if state.tree.size() != start {
                return Err(invalid_scan());
            }
            let related = state.commit(actions, decrypted)?;
            if root.is_some_and(|r| state.tree.root().to_bytes() != r) {
                return Err(invalid_scan());
            }
            let result = if summarize {
                Some(state.summary(true)?)
            } else {
                None
            };
            Ok(json!({"related":related, "result":result}))
        })
    })
}

#[cfg(target_arch = "wasm32")]
mod abi {
    use super::*;
    use std::{
        ffi::{CString, c_char},
        ptr,
    };

    #[unsafe(no_mangle)]
    /// # Safety
    /// The caller holds a unique allocation of exactly length bytes.
    pub unsafe extern "C" fn nito_orchard_lane(
        op: u32,
        start: u32,
        data: *mut u8,
        length: usize,
    ) -> u32 {
        if data.is_null() || length == 0 || length > MAX_BATCH * ACTION {
            return 0;
        }
        let bytes = unsafe { std::slice::from_raw_parts_mut(data, length) };
        let ok = match op {
            0 if length == 192 => SESSION_KEYS.with(|slot| {
                let Some(keys) = slot.get() else { return false };
                for (out, (_, viewing, _, _)) in bytes.chunks_exact_mut(96).zip(keys) {
                    out.copy_from_slice(&viewing.to_bytes());
                }
                true
            }),
            1 => initialize(bytes).is_ok(),
            2 => SESSION_KEYS.with(|slot| {
                slot.get()
                    .is_some_and(|keys| trial(keys, start.into(), bytes).is_ok())
            }),
            _ => false,
        };
        u32::from(ok)
    }

    #[unsafe(no_mangle)]
    /// # Safety
    /// The caller owns an initialized allocation of length bytes and must
    /// release the returned envelope with nito_wallet_crypto_free.
    pub unsafe extern "C" fn nito_orchard_scan(data: *const u8, length: usize) -> *mut c_char {
        if data.is_null() || length > 41 + MAX_BATCH * (ACTION + MATCH) {
            return ptr::null_mut();
        }
        let request = unsafe { std::slice::from_raw_parts(data, length) };
        let envelope = match scan(request) {
            Ok(result) => json!({"ok":true,"result":result}),
            Err(err) => json!({"ok":false,"error":{"code":err.code(),"message":err.to_string()}}),
        };
        CString::new(envelope.to_string())
            .map(CString::into_raw)
            .unwrap_or(ptr::null_mut())
    }
}

#[cfg(test)]
mod tests;
