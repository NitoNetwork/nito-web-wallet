use super::*;
use serde::Serialize;

type NoteValueAt = (u64, u32);
const OFFER_MIN_NOTES: usize = 11;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    notes: Vec<ScannedNote>,
    fee_rate: String,
    recipients: Option<Vec<RecipientRequest>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Batch {
    positions: Vec<u32>,
    amount_sats: String,
    fee_sats: String,
    virtual_size: usize,
    weight: usize,
}

fn batch(notes: &[NoteValueAt], fee: Fee) -> Option<(Batch, NoteValueAt)> {
    if !(2..=MAX_ACTIONS).contains(&notes.len()) {
        return None;
    }
    let size = transaction_sizes(0, notes.len());
    let cost = fee.for_vsize(size.fee_vsize);
    let sum: u64 = notes.iter().map(|note| note.0).sum();
    if sum <= cost || size.weight > MAX_STANDARD_TX_WEIGHT {
        return None;
    }
    let net = sum - cost;
    Some((
        Batch {
            positions: notes.iter().map(|note| note.1).collect(),
            amount_sats: net.to_string(),
            fee_sats: cost.to_string(),
            virtual_size: size.fee_vsize,
            weight: size.weight,
        },
        (net, notes[0].1),
    ))
}

fn sort_notes(notes: &mut [NoteValueAt]) {
    notes.sort_unstable_by_key(|&(value, pos)| (Reverse(value), pos));
}

fn manual_groups(notes: &[NoteValueAt], fee: Fee) -> Result<Vec<Batch>, CryptoError> {
    if notes.len() < OFFER_MIN_NOTES {
        return Err(invalid(
            "Too few confirmed Orchard notes for a consolidation",
        ));
    }
    // Leave a single remainder untouched. Spread larger inputs across the other
    // groups so a final group of tiny notes need not fund an entire proof alone.
    let count = notes.len() - usize::from(notes.len() % MAX_ACTIONS == 1);
    let groups = count.div_ceil(MAX_ACTIONS);
    let mut inputs = vec![Vec::new(); groups];
    for (index, note) in notes[..count].iter().enumerate() {
        inputs[index % groups].push(*note);
    }
    let batches: Vec<_> = inputs
        .iter()
        .filter_map(|group| batch(group, fee).map(|p| p.0))
        .collect();
    if batches.is_empty() {
        return Err(CryptoError::InsufficientFunds);
    }
    Ok(batches)
}

fn payment_fee(
    remaining: &[NoteValueAt],
    merged: &[NoteValueAt],
    outputs: &[(Recipient, u64)],
    fee: Fee,
) -> Option<u64> {
    // Only the largest 50 values could enter a single payment. Remaining is sorted.
    let candidates: Vec<_> = remaining
        .iter()
        .take(MAX_ACTIONS)
        .chain(merged)
        .copied()
        .collect();
    select_notes(candidates, |n| *n, outputs.to_vec(), fee, None)
        .ok()
        .map(|s| s.fee)
}

fn payment_groups(
    mut notes: Vec<NoteValueAt>,
    outputs: &[(Recipient, u64)],
    fee: Fee,
) -> Result<(Vec<Batch>, u64, u64), CryptoError> {
    if payment_fee(&notes, &[], outputs, fee).is_some() {
        return Err(invalid("Orchard payment fits in one transaction"));
    }
    let amount: u64 = outputs.iter().map(|o| o.1).sum();
    let mut first_wave = Vec::new();
    let mut later_fees = 0;
    let mut first = true;
    loop {
        if notes.len() <= MAX_ACTIONS || notes.iter().map(|n| n.0).sum::<u64>() <= amount {
            return Err(CryptoError::InsufficientFunds);
        }
        let mut merged = Vec::new();
        let mut remaining = notes.as_slice();
        while remaining.len() >= 2 {
            let limit = MAX_ACTIONS.min(remaining.len());
            // Prove the final payment with its actual outputs and fee. Try the
            // smallest sufficient last group before committing a full group.
            let mut selected = None;
            for count in 2..=limit {
                let Some((group, output)) = batch(&remaining[..count], fee) else {
                    continue;
                };
                merged.push(output);
                let final_fee = payment_fee(&remaining[count..], &merged, outputs, fee);
                merged.pop();
                if final_fee.is_some() || count == limit {
                    selected = Some((count, group, output, final_fee));
                    break;
                }
            }
            let Some((count, group, output, final_fee)) = selected else {
                break;
            };
            if first {
                first_wave.push(group);
            } else {
                later_fees += fee.for_vsize(group.virtual_size);
            }
            if let Some(final_fee) = final_fee {
                return Ok((first_wave, later_fees, final_fee));
            }
            merged.push(output);
            remaining = &remaining[count..];
        }
        if merged.is_empty() {
            return Err(CryptoError::InsufficientFunds);
        }
        merged.extend_from_slice(remaining);
        notes = merged;
        sort_notes(&mut notes);
        first = false;
    }
}

pub(crate) fn plan_consolidation(request: &str) -> Result<Value, CryptoError> {
    let request: Request = parse_json(request)?;
    let fee = Fee::Rate(parse_fee_rate(&request.fee_rate)?);
    let mut notes = scanned_values(request.notes)?;
    sort_notes(&mut notes);
    let before = notes.len();
    let mut direct_max = None;
    let (batches, later_fees, final_fee) = if let Some(recipients) = request.recipients {
        let outputs = parse_outputs(recipients, None)?;
        let amount = outputs
            .iter()
            .try_fold(0u64, |sum, o| sum.checked_add(o.1))
            .filter(|sum| *sum <= MAX_MONEY)
            .ok_or_else(|| invalid("Invalid Orchard payment total"))?;
        if amount >= notes.iter().map(|n| n.0).sum() {
            return Err(CryptoError::InsufficientFunds);
        }
        let output_bytes = outputs.iter().map(|o| o.0.serialized_output_size()).sum();
        let private = outputs
            .iter()
            .filter(|o| matches!(o.0, Recipient::Orchard(_)))
            .count();
        let mut sum = 0;
        let mut maximum = 0;
        for (index, n) in notes.iter().take(MAX_ACTIONS).enumerate() {
            sum += n.0;
            let actions = BundleType::DEFAULT
                .num_actions(FLAGS, index + 1, private)
                .map_err(|_| invalid("Invalid Orchard layout"))?;
            let size = transaction_sizes(output_bytes, actions);
            if size.weight <= MAX_STANDARD_TX_WEIGHT {
                maximum = maximum.max(sum.saturating_sub(fee.for_vsize(size.fee_vsize)));
            }
        }
        direct_max = Some(maximum.to_string());
        payment_groups(notes, &outputs, fee)?
    } else {
        (manual_groups(&notes, fee)?, 0, 0)
    };
    let after = before - batches.iter().map(|b| b.positions.len() - 1).sum::<usize>();
    Ok(
        json!({ "batches": batches, "before": before, "after": after,
        "directMaxSats": direct_max, "laterFeeSats": later_fees.to_string(),
        "paymentFeeSats": final_fee.to_string() }),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    fn notes(n: u32) -> Vec<NoteValueAt> {
        (0..n).map(|p| (100_000_000, p)).collect()
    }
    #[test]
    fn optional_and_required_batches_use_different_thresholds() {
        let fee = Fee::Rate(2_000);
        assert!(manual_groups(&notes(10), fee).is_err());
        for (n, lots) in [(11, 1), (50, 1), (51, 1), (200, 4), (1_000, 20)] {
            let b = manual_groups(&notes(n), fee).unwrap();
            assert_eq!(b.len(), lots);
            assert!(b.iter().all(|v| (2..=50).contains(&v.positions.len())));
        }
        let script = Recipient::Transparent(vec![0; 22]);
        let pay = |value| vec![(script.clone(), value)];
        assert!(payment_fee(&notes(200), &[], &pay(100_000_000), fee).is_some());
        let (b, _, _) = payment_groups(notes(51), &pay(5_050_000_000), fee).unwrap();
        assert_eq!(b.len(), 1);
        assert_eq!(b[0].positions.len(), 2);
        assert!(payment_groups(notes(51), &pay(5_099_999_999), fee).is_err());
        let (b, later, _) = payment_groups(notes(2_501), &pay(250_070_000_000), fee).unwrap();
        assert_eq!(b.len(), 50);
        assert!(later > 0);
    }
}
