use std::collections::{BTreeMap, BTreeSet};

type Nullifier = [u8; 32];
const PAGE_SIZE: usize = 256;
const PAGE_GROWTH: usize = 16;

// Index each sorted page by its inclusive lower bound. The first page always
// starts at zero, even when the smallest nullifier arrives late in the scan.
// Splitting only one small page avoids growing a second copy of the full
// history in the WASM heap. Compare all 32 bytes, including on prefix ties.
#[derive(Default)]
pub(super) struct NullifierSet {
    pages: BTreeMap<Nullifier, Vec<Nullifier>>,
    dirty: BTreeSet<Nullifier>,
    cold: usize,
}

impl NullifierSet {
    pub(super) fn missing(&self, value: &Nullifier) -> Option<Nullifier> {
        if self.cold == 0 {
            return None;
        }
        self.pages
            .range(..=*value)
            .next_back()
            .and_then(|(lower, page)| page.is_empty().then_some(*lower))
    }

    pub(super) fn contains(&self, value: &Nullifier) -> bool {
        self.pages
            .range(..=*value)
            .next_back()
            .is_some_and(|(_, page)| page.binary_search(value).is_ok())
    }

    pub(super) fn insert(&mut self, value: Nullifier) -> bool {
        let Some((lower, page)) = self.pages.range_mut(..=value).next_back() else {
            self.pages.insert([0; 32], vec![value]);
            self.dirty.insert([0; 32]);
            return true;
        };
        if page.is_empty() {
            return false;
        }
        let Err(index) = page.binary_search(&value) else {
            return false;
        };
        self.dirty.insert(*lower);

        if page.len() == page.capacity() && page.len() >= PAGE_GROWTH {
            page.reserve_exact(PAGE_GROWTH);
        }
        page.insert(index, value);
        if page.len() == PAGE_SIZE {
            let upper = page.split_off(PAGE_SIZE / 2);
            page.shrink_to_fit();
            self.dirty.insert(upper[0]);
            self.pages.insert(upper[0], upper);
        }
        true
    }
}

// Only the directory is opened on login. A page is restored in full before
// the first lookup in its interval. The index remains exact across sessions.
#[cfg(any(test, all(target_arch = "wasm32", not(target_os = "wasi"))))]
impl NullifierSet {
    pub(super) fn directory(data: &[u8], total: u64) -> Option<Self> {
        let mut result = Self::default();
        let mut count = 0u64;
        if !data.len().is_multiple_of(34) {
            return None;
        }
        for item in data.chunks_exact(34) {
            let key: Nullifier = item[..32].try_into().ok()?;
            let len = usize::from(u16::from_le_bytes(item[32..].try_into().ok()?));
            if len == 0
                || len >= PAGE_SIZE
                || (data.len() > 34 && len < PAGE_SIZE / 2)
                || result
                    .pages
                    .last_key_value()
                    .map_or(key != [0; 32], |(last, _)| key <= *last)
            {
                return None;
            }
            count += len as u64;
            result.pages.insert(key, Vec::new());
        }
        result.cold = result.pages.len();
        (count == total).then_some(result)
    }

    pub(super) fn install(&mut self, data: &[u8]) -> Option<()> {
        let lower: Nullifier = data.get(..32)?.try_into().ok()?;
        if self.cold == 0 || !self.pages.get(&lower)?.is_empty() {
            return None;
        }
        let size = usize::from(u16::from_le_bytes(data.get(32..34)?.try_into().ok()?));
        if size == 0 || size >= PAGE_SIZE || data.len() != 34 + 32 * size {
            return None;
        }
        let mut page = Vec::with_capacity(size);
        for chunk in data[34..].chunks_exact(32) {
            let nf: Nullifier = chunk.try_into().ok()?;
            if page.last().is_some_and(|last| *last >= nf) {
                return None;
            }
            page.push(nf);
        }
        if (lower != [0; 32] && page[0] != lower)
            || self.pages.range(..=page[size - 1]).next_back()?.0 != &lower
        {
            return None;
        }
        self.pages.insert(lower, page);
        self.cold -= 1;
        Some(())
    }

    pub(super) fn take_pages(&mut self, out: &mut [u8]) -> Option<usize> {
        if out.len() < 34 + 32 * PAGE_SIZE {
            return None;
        }
        let mut used = 0;
        while let Some(lower) = self.dirty.first().copied() {
            let page = self.pages.get(&lower)?;
            let len = 34 + page.len() * 32;
            if used + len > out.len() {
                break;
            }
            out[used..used + 32].copy_from_slice(&lower);
            out[used + 32..used + 34].copy_from_slice(&(page.len() as u16).to_le_bytes());
            for (dest, nf) in out[used + 34..used + len].chunks_exact_mut(32).zip(page) {
                dest.copy_from_slice(nf);
            }
            used += len;
            self.dirty.remove(&lower);
        }
        Some(used)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    fn key(i: u32) -> Nullifier {
        let mut bytes = [0; 32];
        bytes[28..].copy_from_slice(&i.to_be_bytes());
        bytes
    }

    #[test]
    fn retains_first_and_last_keys_across_splits_with_common_prefixes() {
        let mut set = NullifierSet::default();
        assert!(!set.contains(&[0; 32]));
        assert!(set.insert([u8::MAX; 32]));
        for i in (0..4096).rev() {
            assert!(set.insert(key(i * 2)));
        }
        assert!(!set.insert([u8::MAX; 32]));
        for i in 0..4096 {
            assert!(set.contains(&key(i * 2)));
            assert!(!set.insert(key(i * 2)));
            assert!(!set.contains(&key(i * 2 + 1)));
        }
    }

    #[test]
    fn lazy_pages_reject_duplicates_in_cold_intervals_and_only_rewrite_changes() {
        let mut set = NullifierSet::default();
        for i in 0..2048 {
            assert!(set.insert(key(i * 2)));
        }
        let mut pages = vec![0; 100000];
        let len = set.take_pages(&mut pages).unwrap();
        let mut data = &pages[..len];
        let mut directory = Vec::new();
        let mut intervals = BTreeMap::new();
        while !data.is_empty() {
            let lower: Nullifier = data[..32].try_into().unwrap();
            let count = usize::from(u16::from_le_bytes(data[32..34].try_into().unwrap()));
            directory.extend_from_slice(&data[..34]);
            let (page, rest) = data.split_at(34 + count * 32);
            intervals.insert(lower, page);
            data = rest;
        }
        assert!(NullifierSet::directory(&directory, 2047).is_none());
        let mut cold = NullifierSet::directory(&directory, 2048).unwrap();
        assert_eq!(cold.take_pages(&mut vec![0; 10000]), Some(0));
        for n in [12, 3094, 872] {
            let lower = cold.missing(&key(n)).unwrap();
            assert!(!cold.insert(key(n)));
            let page = intervals[&lower];
            assert!(cold.install(&page[..page.len() - 1]).is_none());
            cold.install(page).unwrap();
            assert!(cold.contains(&key(n)));
            assert!(!cold.insert(key(n)));
            assert!(cold.insert(key(n + 1)));
            let mut dirty = vec![0; 10000];
            assert_eq!(cold.take_pages(&mut dirty), Some(page.len() + 32));
            assert_eq!(&dirty[..32], &lower);
        }
        assert!(cold.missing(&key(1800)).is_some());
    }

    #[test]
    fn matches_hash_set_for_interleaved_inserts_and_repeats() {
        let mut set = NullifierSet::default();
        let mut reference = HashSet::new();
        for i in 0..20_000 {
            let mut value = key(i * 7_919 % 12_289);
            value.reverse();
            assert_eq!(set.contains(&value), reference.contains(&value));
            assert_eq!(set.insert(value), reference.insert(value));
        }
        assert!(set.pages.len() > 1);
        for (&lower, page) in &set.pages {
            assert!((PAGE_SIZE / 2..PAGE_SIZE).contains(&page.len()));
            assert!(page.capacity() <= PAGE_SIZE);
            assert!(page.is_sorted());
            assert!(lower <= page[0]);
        }
        assert!(reference.iter().all(|value| set.contains(value)));
    }
}
