use std::collections::BTreeMap;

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
}

impl NullifierSet {
    pub(super) fn contains(&self, value: &Nullifier) -> bool {
        self.pages
            .range(..=*value)
            .next_back()
            .is_some_and(|(_, page)| page.binary_search(value).is_ok())
    }

    pub(super) fn insert(&mut self, value: Nullifier) -> bool {
        let Some((_, page)) = self.pages.range_mut(..=value).next_back() else {
            self.pages.insert([0; 32], vec![value]);
            return true;
        };
        let Err(index) = page.binary_search(&value) else {
            return false;
        };

        if page.len() == page.capacity() && page.len() >= PAGE_GROWTH {
            page.reserve_exact(PAGE_GROWTH);
        }
        page.insert(index, value);
        if page.len() == PAGE_SIZE {
            let upper = page.split_off(PAGE_SIZE / 2);
            page.shrink_to_fit();
            self.pages.insert(upper[0], upper);
        }
        true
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
