// Included in the locked Zakura Halo2 prover module for the shared-memory worker.
static PROOF_OBSERVER: std::sync::OnceLock<fn(u32)> = std::sync::OnceLock::new();

/// Register one observer on the calling thread of this browser prover.
pub fn observe_proof_stages(report: fn(u32)) {
    let _ = PROOF_OBSERVER.set(report);
}

fn completed_proof_stage(stage: u32, total: u32) {
    if let Some(report) = PROOF_OBSERVER.get() {
        report(100 * stage / total);
    }
}
