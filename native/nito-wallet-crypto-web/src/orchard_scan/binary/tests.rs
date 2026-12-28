use super::*;
use incrementalmerkletree::frontier::CommitmentTree;
use orchard::{
    note::{NoteVersion, RandomSeed, Rho},
    note_encryption::OrchardNoteEncryption,
    value::NoteValue,
};
use zcash_note_encryption::Domain;

fn keys() -> ViewingKeys {
    let words = bip39::Mnemonic::from_entropy(&[42; 16])
        .unwrap()
        .to_string();
    viewing_keys(&words, "binary scan").unwrap()
}

fn payment(
    keys: &ViewingKeys,
    position: u32,
    branch: usize,
    nf: [u8; 32],
    value: u64,
) -> (Action, [u8; 32]) {
    let (_, viewing, incoming, _) = &keys[branch];
    let rho = Rho::from_bytes(&nf).unwrap();
    let index = if position == 4 { 1_000_000 } else { position };
    let note = Note::from_parts(
        incoming.address_at(index),
        NoteValue::from_raw(value),
        rho,
        RandomSeed::from_bytes([position as u8; 32], &rho).unwrap(),
        NoteVersion::V2,
    )
    .unwrap();
    let enc = OrchardNoteEncryption::new(None, note, [0; 512]);
    (
        Action {
            position,
            nullifier: hex::encode(nf),
            cmx: hex::encode(ExtractedNoteCommitment::from(note.commitment()).to_bytes()),
            ephemeral_key: hex::encode(OrchardDomain::epk_bytes(enc.epk()).0),
            compact_ciphertext: hex::encode(&enc.encrypt_note_plaintext()[..52]),
        },
        note.nullifier(viewing).to_bytes(),
    )
}

fn records(actions: &[Action]) -> Vec<u8> {
    let mut bytes = Vec::new();
    for a in actions {
        for field in [
            &a.nullifier,
            &a.cmx,
            &a.ephemeral_key,
            &a.compact_ciphertext,
        ] {
            bytes.extend(hex::decode(field).unwrap());
        }
    }
    bytes
}

fn root(actions: &[Action]) -> [u8; 32] {
    let mut tree = CommitmentTree::<MerkleHashOrchard, 32>::empty();
    for a in actions {
        tree.append(MerkleHashOrchard::from_bytes(&parse_bytes(&a.cmx).unwrap()).unwrap())
            .unwrap();
    }
    tree.root().to_bytes()
}

fn frame(flags: u8, start: u64, root: &[u8], data: &[u8]) -> Vec<u8> {
    [&[flags][..], &start.to_le_bytes(), root, data].concat()
}

#[test]
fn parallel_and_serial_scans_agree_on_spends_indices_balances_and_paths() {
    let keys = keys();
    let other = viewing_keys(
        &bip39::Mnemonic::from_entropy(&[19; 16])
            .unwrap()
            .to_string(),
        "",
    )
    .unwrap();
    let (first, spend_first) = payment(&keys, 0, 0, [1; 32], 25);
    let (change, spend_change) = payment(&keys, 1, 1, [2; 32], 15);
    let actions = vec![
        first,
        change,
        payment(&other, 2, 0, [3; 32], 75).0,
        payment(&keys, 3, 0, [4; 32], 0).0,
        payment(&keys, 4, 0, [5; 32], 12).0,
        payment(&other, 5, 0, spend_change, 2).0,
        payment(&keys, 6, 1, spend_first, 23).0,
        payment(&keys, 7, 0, [8; 32], 4).0,
    ];
    let anchor = root(&actions);
    let expected = read_snapshot(&keys, &hex::encode(anchor), actions.clone()).unwrap();
    let summary = expected.summary(true).unwrap();
    assert_eq!(summary["confirmedSats"], "39");
    assert_eq!(summary["usedIndices"], json!([0, 7, 1_000_000]));
    let paths = json!(expected.witnesses(None).unwrap());
    let viewing: Vec<u8> = keys
        .iter()
        .flat_map(|(_, key, _, _)| key.to_bytes())
        .collect();
    SESSION_KEYS.with(|slot| assert!(slot.set(keys).is_ok()));
    let data = records(&actions);
    let serial = scan(&frame(7, 0, &anchor, &data)).unwrap();
    assert_eq!(serial["result"], summary);
    assert_eq!(serial["related"], json!([0, 1, 4, 5, 6, 7]));

    // Each lane reconstructs its two scoped keys independently. Split unevenly
    // to exercise both individual and batched trial decryption.
    let mut lanes = data.clone();
    std::thread::scope(|s| {
        for (i, chunk) in lanes.chunks_mut(5 * ACTION).enumerate() {
            let viewing = &viewing;
            s.spawn(move || {
                initialize(viewing).unwrap();
                assert!(initialize(viewing).is_err());
                SESSION_KEYS
                    .with(|slot| trial(slot.get().unwrap(), (i * 5) as u64, chunk).unwrap());
            });
        }
    });
    let results = [
        &lanes[..5 * MATCH],
        &lanes[5 * ACTION..5 * ACTION + 3 * MATCH],
    ]
    .concat();
    assert_eq!(
        results
            .chunks_exact(MATCH)
            .map(|row| row[4])
            .collect::<Vec<_>>(),
        [2, 1, 0, 0, 2, 0, 1, 2]
    );

    // The coordinator receives the same ordered results under different page boundaries.
    for ends in [vec![8], vec![1, 3, 7, 8]] {
        let mut start = 0;
        let mut related = Vec::new();
        for end in ends {
            let flags = 8 | 2 | u8::from(start == 0) | if end == 8 { 4 } else { 0 };
            let mut request = frame(
                flags,
                start as u64,
                &root(&actions[..end]),
                &data[start * ACTION..end * ACTION],
            );
            request.extend_from_slice(&results[start * MATCH..end * MATCH]);
            let got = scan(&request).unwrap();
            related.extend_from_slice(got["related"].as_array().unwrap());
            if end == 8 {
                assert_eq!(got["result"], summary);
            } else {
                assert!(got["result"].is_null());
            }
            start = end;
        }
        assert_eq!(Value::Array(related), serial["related"]);
        assert_eq!(
            SCAN_TREE.with(|slot| json!(slot.borrow().witnesses(None).unwrap())),
            paths
        );
    }
    let empty = scan(&frame(15, 0, &root(&[]), &[])).unwrap();
    assert_eq!(
        empty["result"],
        json!({"confirmedSats":"0","notes":[],"usedIndices":[]})
    );
    assert_eq!(scan(&frame(7, 0, &anchor, &data)).unwrap(), serial);
}

#[test]
fn restored_frontier_keeps_witnesses_change_and_spends_across_subtrees() {
    let keys = keys();
    let mut actions = Vec::new();
    let mut spends = Vec::new();
    for i in 0..15u32 {
        let nf = if i == 7 {
            spends[0]
        } else if i == 10 {
            spends[3]
        } else {
            [i as u8 + 1; 32]
        };
        let (action, spend) = payment(
            &keys,
            i,
            i as usize % 2,
            nf,
            if i == 6 { 0 } else { 51 + i as u64 },
        );
        actions.push(action);
        spends.push(spend);
    }
    let final_state = read_snapshot(&keys, &hex::encode(root(&actions)), actions.clone()).unwrap();
    for cut in [0, 1, 2, 5, 7, 8, 10, 11, 12, 14] {
        let mut state = read_snapshot(
            &keys,
            &hex::encode(root(&actions[..cut])),
            actions[..cut].to_vec(),
        )
        .unwrap();
        let mut data = vec![0; 16384];
        let len = state.checkpoint(0, &mut data).unwrap();
        data.truncate(len);
        let mut page = vec![0; 16384];
        let used = state.checkpoint(2, &mut page).unwrap();
        page.truncate(used);
        if cut > 0 {
            data.extend(&page[..34]);
        }
        let mut resumed = ScanTree::default();
        for n in [0, 3, 10, 43, data.len() - 1] {
            assert!(resumed.checkpoint(1, &mut data[..n]).is_none());
        }
        data[12] ^= 1;
        assert!(resumed.checkpoint(1, &mut data).is_none());
        data[12] ^= 1;
        assert_eq!(resumed.checkpoint(1, &mut data), Some(1));
        assert_eq!(resumed.summary(true).unwrap(), state.summary(true).unwrap());
        assert_eq!(
            json!(resumed.witnesses(None).unwrap()),
            json!(state.witnesses(None).unwrap())
        );
        if cut > 0 {
            assert!(resumed.append(&keys, vec![actions[cut].clone()]).is_err());
            assert_eq!(resumed.checkpoint(4, &mut [1; 32]), Some(32));
            assert_eq!(resumed.checkpoint(3, &mut page), Some(1));
            assert!(resumed.checkpoint(3, &mut page).is_none());
            assert_eq!(resumed.checkpoint(4, &mut [1; 32]), Some(0));
            let mut duplicate = actions[0].clone();
            duplicate.position = cut as u32;
            assert!(resumed.append(&keys, vec![duplicate]).is_err());
        }
        resumed.append(&keys, actions[cut..].to_vec()).unwrap();
        assert_eq!(
            resumed.summary(true).unwrap(),
            final_state.summary(true).unwrap()
        );
        assert_eq!(
            json!(resumed.witnesses(None).unwrap()),
            json!(final_state.witnesses(None).unwrap())
        );
        assert_eq!(resumed.tree.root(), final_state.tree.root());
    }
}

#[test]
fn rejects_truncated_records_invalid_flags_and_out_of_range_positions() {
    assert!(initialize(&[0; 191]).is_err());
    assert!(initialize(&[0xff; 192]).is_err());
    assert!(unpack(0, &vec![0; ACTION * (MAX_BATCH + 1)]).is_err());
    assert!(unpack(u32::MAX as u64, &[0; ACTION]).is_ok());
    assert!(unpack(1 << 32, &[0; ACTION]).is_err());
    assert!(unpack(u64::MAX, &[]).is_err());
    SESSION_KEYS.with(|slot| assert!(slot.set(keys()).is_ok()));
    for request in [
        vec![0; 8],
        frame(16, 0, &[], &[]),
        frame(2, 0, &[0; 31], &[]),
        frame(4, 0, &[], &[]),
        frame(1, 1, &[], &[]),
        frame(0, 1, &[], &[]),
        frame(1, 0, &[], &[0; ACTION - 1]),
        frame(9, 0, &[], &[0; ACTION + MATCH - 1]),
        frame(1, 0, &[], &[0xff; ACTION]),
    ] {
        assert!(scan(&request).is_err());
    }
}

#[test]
fn rejects_mismatched_results_invalid_receipts_and_hidden_data() {
    let actions = unpack(17, &[0; 2 * ACTION]).unwrap();
    let mut rows = [0; 2 * MATCH];
    rows[0] = 17;
    rows[MATCH] = 18;
    assert!(matches(&rows, &actions).is_ok());
    assert!(matches(&rows[..MATCH], &actions).is_err());
    rows.swap(0, MATCH);
    assert!(matches(&rows, &actions).is_err());
    rows.swap(0, MATCH);
    rows[5] = 1;
    assert!(matches(&rows, &actions).is_err());
    rows[4] = 3;
    assert!(matches(&rows, &actions).is_err());
    rows[4] = 1;
    rows[45] = 1;
    assert!(matches(&rows, &actions).is_err());
    rows[4] = 2;
    assert!(matches(&rows, &actions).is_ok());
    for bad in [0, MAX_MONEY + 1] {
        rows[5..13].copy_from_slice(&bad.to_le_bytes());
        assert!(matches(&rows, &actions).is_err());
    }
    rows[5..13].copy_from_slice(&1u64.to_le_bytes());
    rows[13..45].fill(0xff);
    assert!(matches(&rows, &actions).is_err());
}

#[test]
fn rejects_stale_roots_and_duplicate_spends_across_batches_then_replays() {
    let keys = keys();
    let original = payment(&keys, 0, 0, [1; 32], 25).0;
    let replacement = payment(&keys, 0, 0, [1; 32], 45).0;
    let data = records(std::slice::from_ref(&original));
    let anchor = root(&[original]);
    let alternative = records(std::slice::from_ref(&replacement));
    let new_root = root(&[replacement]);
    SESSION_KEYS.with(|slot| assert!(slot.set(keys).is_ok()));
    assert!(scan(&frame(7, 0, &anchor, &alternative)).is_err());
    assert!(scan(&frame(3, 0, &anchor, &data)).is_ok());
    assert!(scan(&frame(0, 1, &[], &alternative)).is_err());
    let replay = scan(&frame(7, 0, &new_root, &alternative)).unwrap();
    assert_eq!(replay["result"]["confirmedSats"], "45");
    assert_eq!(
        scan(&frame(6, 1, &new_root, &[])).unwrap()["result"],
        replay["result"]
    );
}
