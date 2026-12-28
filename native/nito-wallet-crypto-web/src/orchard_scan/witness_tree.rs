//! Keep Orchard authentication paths shared until a note is selected for spending.

use std::{cell::OnceCell, rc::Rc};

use incrementalmerkletree::{Hashable, Level, Position, Source, frontier::Frontier};
use orchard::tree::MerkleHashOrchard;

use super::{CryptoError, invalid_scan};

const DEPTH: u8 = 32;

#[derive(Clone, Debug)]
enum Retention {
    HashOnly,
    Note,
    Branch(Rc<[Node; 2]>),
}

#[derive(Clone, Debug)]
struct Node {
    hash: MerkleHashOrchard,
    retention: Retention,
}

impl Node {
    fn hash_only(hash: MerkleHashOrchard) -> Self {
        Self {
            hash,
            retention: Retention::HashOnly,
        }
    }

    fn retained(&self) -> bool {
        !matches!(self.retention, Retention::HashOnly)
    }

    // Drop a spent note's branch only up to the nearest other retained path.
    // Its hash remains the correct sibling for any future note.
    fn forget(&mut self, position: u32, height: usize) -> Result<(), CryptoError> {
        match (&mut self.retention, height) {
            (Retention::Note, 0) => self.retention = Retention::HashOnly,
            (Retention::Branch(children), 1..) => {
                let bit = height - 1;
                let children = Rc::make_mut(children);
                children[((position >> bit) & 1) as usize].forget(position, bit)?;
                if !children.iter().any(Node::retained) {
                    self.retention = Retention::HashOnly;
                }
            }
            _ => return Err(invalid_scan()),
        }
        Ok(())
    }
}

impl Hashable for Node {
    fn empty_leaf() -> Self {
        Self::hash_only(MerkleHashOrchard::empty_leaf())
    }

    fn empty_root(level: Level) -> Self {
        Self::hash_only(MerkleHashOrchard::empty_root(level))
    }

    fn combine(level: Level, left: &Self, right: &Self) -> Self {
        let hash = MerkleHashOrchard::combine(level, &left.hash, &right.hash);
        if left.retained() || right.retained() {
            Self {
                hash,
                retention: Retention::Branch(Rc::new([left.clone(), right.clone()])),
            }
        } else {
            Self::hash_only(hash)
        }
    }
}

pub(super) struct WitnessTree {
    // Frontier owns the newest leaf and the complete subtrees to its left.
    // A subtree without unspent notes occupies just one hash. At most 32
    // branches per retained note are needed, shared between nearby notes.
    frontier: Frontier<Node, DEPTH>,
    padded_root: OnceCell<Node>,
}

impl Default for WitnessTree {
    fn default() -> Self {
        Self {
            frontier: Frontier::empty(),
            padded_root: OnceCell::new(),
        }
    }
}

impl WitnessTree {
    pub(super) fn size(&self) -> u64 {
        self.frontier.tree_size()
    }

    pub(super) fn append(
        &mut self,
        hash: MerkleHashOrchard,
        track: bool,
    ) -> Result<(), CryptoError> {
        self.padded_root.take();
        let retention = if track {
            Retention::Note
        } else {
            Retention::HashOnly
        };
        if !self.frontier.append(Node { hash, retention }) {
            return Err(invalid_scan());
        }
        Ok(())
    }

    pub(super) fn forget(&mut self, position: u32) -> Result<(), CryptoError> {
        let tip = self.frontier.value().ok_or_else(invalid_scan)?;
        let target = Position::from(u64::from(position));
        let mut leaf = tip.leaf().clone();
        let mut ommers = tip.ommers().to_vec();
        if target == tip.position() {
            leaf.forget(position, 0)?;
        } else {
            // A previous leaf belongs to exactly one complete left sibling
            // (ommer) of the frontier. The library supplies its level and index.
            let (addr, Source::Past(i)) = tip
                .position()
                .witness_addrs(DEPTH.into())
                .find(|(addr, _)| addr.position_range().contains(&target))
                .ok_or_else(invalid_scan)?
            else {
                return Err(invalid_scan());
            };
            ommers[usize::from(i)].forget(position, usize::from(addr.level()))?;
        }
        self.frontier =
            Frontier::from_parts(tip.position(), leaf, ommers).map_err(|_| invalid_scan())?;
        self.padded_root.take();
        Ok(())
    }

    fn root_node(&self) -> &Node {
        self.padded_root.get_or_init(|| self.frontier.root())
    }

    pub(super) fn root(&self) -> MerkleHashOrchard {
        self.root_node().hash
    }

    pub(super) fn path(&self, position: u32) -> Result<[MerkleHashOrchard; 32], CryptoError> {
        let mut siblings = [MerkleHashOrchard::empty_leaf(); 32];
        let mut node = self.root_node();
        for (bit, sibling) in siblings.iter_mut().enumerate().rev() {
            let Retention::Branch(children) = &node.retention else {
                return Err(invalid_scan());
            };
            let side = ((position >> bit) & 1) as usize;
            *sibling = children[side ^ 1].hash;
            node = &children[side];
        }
        if !matches!(node.retention, Retention::Note) {
            return Err(invalid_scan());
        }
        Ok(siblings)
    }
}

#[cfg(any(test, all(target_arch = "wasm32", not(target_os = "wasi"))))]
impl WitnessTree {
    // Positions of unspent notes determine the shape of the entire pruned
    // frontier. Persist only the hashes of subtrees with no retained leaf.
    pub(super) fn write(&self, out: &mut impl std::io::Write) -> std::io::Result<()> {
        fn save(node: &Node, out: &mut impl std::io::Write) -> std::io::Result<()> {
            match &node.retention {
                Retention::HashOnly => out.write_all(&node.hash.to_bytes()),
                Retention::Note => Ok(()),
                Retention::Branch(children) => {
                    save(&children[0], out)?;
                    save(&children[1], out)
                }
            }
        }
        if let Some(tip) = self.frontier.value() {
            save(tip.leaf(), out)?;
            for sibling in tip.ommers() {
                save(sibling, out)?;
            }
        }
        Ok(())
    }

    pub(super) fn read(
        size: u64,
        leaves: &std::collections::BTreeMap<u32, MerkleHashOrchard>,
        data: &mut &[u8],
    ) -> Option<Self> {
        fn load(
            leaves: &std::collections::BTreeMap<u32, MerkleHashOrchard>,
            start: u64,
            height: u8,
            data: &mut &[u8],
        ) -> Option<Node> {
            let end = start + (1u64 << height);
            if leaves
                .range(start as u32..=(end - 1) as u32)
                .next()
                .is_none()
            {
                let (bytes, rest) = data.split_first_chunk::<32>()?;
                *data = rest;
                let hash = Option::from(MerkleHashOrchard::from_bytes(bytes))?;
                return Some(Node::hash_only(hash));
            }
            if height == 0 {
                return Some(Node {
                    hash: *leaves.get(&(start as u32))?,
                    retention: Retention::Note,
                });
            }
            let left = load(leaves, start, height - 1, data)?;
            let right = load(leaves, start + (1u64 << (height - 1)), height - 1, data)?;
            Some(Node::combine((height - 1).into(), &left, &right))
        }
        if size > 1u64 << DEPTH
            || leaves
                .last_key_value()
                .is_some_and(|(p, _)| u64::from(*p) >= size)
        {
            return None;
        }
        if size == 0 {
            return Some(Self::default());
        }
        let last = size - 1;
        let leaf = load(leaves, last, 0, data)?;
        let mut ommers = Vec::new();
        let mut start = last;
        for height in 0..DEPTH {
            if last & (1u64 << height) != 0 {
                start -= 1u64 << height;
                ommers.push(load(leaves, start, height, data)?);
            }
        }
        let frontier = Frontier::from_parts(Position::from(last), leaf, ommers).ok()?;
        Some(Self {
            frontier,
            padded_root: OnceCell::new(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use incrementalmerkletree::{frontier::CommitmentTree, witness::IncrementalWitness};
    use std::collections::BTreeMap;

    fn leaf(i: u32) -> MerkleHashOrchard {
        let mut bytes = [0; 32];
        bytes[..4].copy_from_slice(&i.to_le_bytes());
        MerkleHashOrchard::from_bytes(&bytes).unwrap()
    }

    #[test]
    fn last_position_has_a_full_path_and_cannot_wrap_to_zero() {
        let tip = u32::MAX;
        let siblings = std::array::from_fn(|level| leaf(level as u32 + 1));
        let frontier = Frontier::from_parts(
            Position::from(u64::from(tip)),
            Node {
                hash: leaf(33),
                retention: Retention::Note,
            },
            siblings.iter().copied().map(Node::hash_only).collect(),
        )
        .unwrap();
        let mut tree = WitnessTree {
            frontier,
            padded_root: OnceCell::new(),
        };
        assert_eq!(tree.size(), 1u64 << DEPTH);
        assert_eq!(tree.path(tip).unwrap(), siblings);
        let root = tree.root();
        assert!(tree.append(leaf(34), true).is_err());
        assert!(tree.path(0).is_err());
        tree.forget(tip).unwrap();
        assert!(tree.path(tip).is_err());
        assert_eq!(tree.root(), root);
    }

    #[test]
    fn matches_incremental_witnesses_across_page_and_subtree_boundaries() {
        let mut tree = WitnessTree::default();
        let mut reference = CommitmentTree::<MerkleHashOrchard, 32>::empty();
        let mut witnesses = BTreeMap::<u32, IncrementalWitness<MerkleHashOrchard, 32>>::new();
        assert_eq!(tree.root(), reference.root());
        for i in 0..139 {
            let hash = leaf(i + 1);
            let track = matches!(i, 0 | 1 | 3 | 31 | 32 | 63 | 64 | 127 | 128 | 138);
            tree.append(hash, track).unwrap();
            reference.append(hash).unwrap();
            for witness in witnesses.values_mut() {
                witness.append(hash).unwrap();
            }
            if track {
                witnesses.insert(i, IncrementalWitness::from_tree(reference.clone()).unwrap());
            }
            if matches!(i, 1 | 6 | 31 | 32 | 64 | 126 | 127 | 128 | 138) {
                assert_eq!(tree.root(), reference.root());
                assert_eq!(tree.size(), reference.size() as u64);
                for (&position, original) in &witnesses {
                    let path = original.path().unwrap();
                    assert_eq!(&tree.path(position).unwrap(), path.path_elems());
                }
                assert!(tree.path(i + 1).is_err());
                if i == 64 {
                    for position in [64, 0, 3, 31] {
                        tree.forget(position).unwrap();
                        assert!(tree.path(position).is_err());
                        witnesses.remove(&position);
                    }
                    assert_eq!(tree.root(), reference.root());
                }
            }
        }
        assert!(tree.path(17).is_err());
        assert!(tree.forget(17).is_err());
        assert!(tree.forget(139).is_err());
        for position in witnesses.into_keys() {
            tree.forget(position).unwrap();
        }
        assert_eq!(tree.root(), reference.root());
        assert!(!tree.root_node().retained());
        let frontier = tree.frontier.value().unwrap();
        assert!(!frontier.leaf().retained());
        assert!(!frontier.ommers().iter().any(Node::retained));
    }
}
