//! An authenticated wallet checkpoint contains no reader keys. Rebuild the
//! pruned frontier before replacing the live reader. The worker appends the
//! authenticated directory of immutable nullifier pages on import.
use super::*;
use std::io::Write;

fn take<const N: usize>(data: &mut &[u8]) -> Option<[u8; N]> {
    let (b, rest) = data.split_first_chunk::<N>()?;
    *data = rest;
    Some(*b)
}

impl ScanTree {
    fn save(&self, out: &mut impl Write) -> std::io::Result<()> {
        out.write_all(b"NOC1")?;
        out.write_all(&self.tree.size().to_le_bytes())?;
        out.write_all(&self.tree.root().to_bytes())?;
        out.write_all(&(self.used_indices.len() as u32).to_le_bytes())?;
        for index in &self.used_indices {
            out.write_all(&index.to_le_bytes())?;
        }
        out.write_all(&(self.notes.len() as u32).to_le_bytes())?;
        for (nf, TrackedNote { action, value }) in &self.notes {
            out.write_all(nf)?;
            out.write_all(&value.to_le_bytes())?;
            out.write_all(&action.position.to_le_bytes())?;
            out.write_all(&action.nf)?;
            out.write_all(&action.cmx)?;
            out.write_all(&action.epk)?;
            out.write_all(&action.ciphertext)?;
        }
        self.tree.write(out)
    }

    fn restore(mut data: &[u8]) -> Option<Self> {
        if take::<4>(&mut data)? != *b"NOC1" {
            return None;
        }
        let size = u64::from_le_bytes(take(&mut data)?);
        if size > 1u64 << 32 {
            return None;
        }
        let root = take::<32>(&mut data)?;
        let mut used_indices = BTreeSet::new();
        let indices = u32::from_le_bytes(take(&mut data)?);
        if u64::from(indices) > size || indices as usize > data.len() / 4 {
            return None;
        }
        for _ in 0..indices {
            if !used_indices.insert(u32::from_le_bytes(take(&mut data)?)) {
                return None;
            }
        }
        let mut notes = BTreeMap::new();
        let mut leaves = BTreeMap::new();
        let count = u32::from_le_bytes(take(&mut data)?);
        if u64::from(count) > size || count as usize > data.len() / 192 {
            return None;
        }
        let mut total = 0u64;
        for _ in 0..count {
            let nf = take(&mut data)?;
            let value = u64::from_le_bytes(take(&mut data)?);
            total = total.checked_add(value)?;
            if value == 0 || total > MAX_MONEY || !bool::from(Nullifier::from_bytes(&nf).is_some())
            {
                return None;
            }
            let action = PackedAction {
                position: u32::from_le_bytes(take(&mut data)?),
                nf: take(&mut data)?,
                cmx: take(&mut data)?,
                epk: take(&mut data)?,
                ciphertext: take(&mut data)?,
            };
            let leaf = Option::from(MerkleHashOrchard::from_bytes(&action.cmx))?;
            if !bool::from(Nullifier::from_bytes(&action.nf).is_some())
                || leaves.insert(action.position, leaf).is_some()
                || notes.insert(nf, TrackedNote { action, value }).is_some()
            {
                return None;
            }
        }
        let tree = WitnessTree::read(size, &leaves, &mut data)?;
        if tree.root().to_bytes() != root {
            return None;
        }
        let nullifiers = NullifierSet::directory(data, size)?;
        Some(Self {
            tree,
            notes,
            used_indices,
            nullifiers,
        })
    }

    pub(super) fn checkpoint(&mut self, op: u32, buf: &mut [u8]) -> Option<usize> {
        match op {
            0 => {
                let mut out = &mut buf[..];
                if self.save(&mut out).is_err() {
                    return Some(0);
                }
                let remaining = out.len();
                Some(buf.len() - remaining)
            }
            1 => {
                *self = Self::restore(buf)?;
                Some(1)
            }
            2 => self.nullifiers.take_pages(buf),
            3 => {
                self.nullifiers.install(buf)?;
                Some(1)
            }
            4 if buf.len().is_multiple_of(32) => {
                let mut missing = BTreeSet::new();
                for chunk in buf.chunks_exact(32) {
                    if let Some(lower) = self.nullifiers.missing(chunk.try_into().ok()?) {
                        missing.insert(lower);
                    }
                }
                let size = missing.len() * 32;
                for (out, key) in buf.chunks_exact_mut(32).zip(missing) {
                    out.copy_from_slice(&key);
                }
                Some(size)
            }
            _ => None,
        }
    }
}

#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
/// # Safety
/// Caller owns a writable allocation of length bytes, wiped after the call.
pub unsafe extern "C" fn nito_orchard_checkpoint(op: u32, data: *mut u8, length: usize) -> i32 {
    if data.is_null() || length == 0 || length > crate::MAX_WASM_BUFFER_BYTES {
        return -1;
    }
    let bytes = unsafe { std::slice::from_raw_parts_mut(data, length) };
    SCAN_TREE.with(|slot| {
        slot.borrow_mut()
            .checkpoint(op, bytes)
            .map_or(-1, |len| len as i32)
    })
}
