// Included in the locked Orchard crate's circuit module for the portable browser build.
mod proof_progress {
    use alloc::vec::Vec;
    use std::{io, sync::OnceLock};

    pub(super) static OBSERVER: OnceLock<fn(u32)> = OnceLock::new();

    pub(super) struct Writer {
        pub(super) bytes: Vec<u8>,
        expected: usize,
        reported: usize,
    }

    impl Writer {
        pub(super) fn new(expected: usize) -> Self {
            Self {
                bytes: Vec::with_capacity(expected),
                expected,
                reported: 0,
            }
        }
    }

    impl io::Write for Writer {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            self.bytes.extend_from_slice(bytes);
            let percent = 100 * self.bytes.len() / self.expected;
            if percent > self.reported {
                self.reported = percent;
                if let Some(report) = OBSERVER.get() {
                    report(percent as u32);
                }
            }
            Ok(bytes.len())
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }
}

/// Registers a local observer of completed proof transcript bytes on this WASM instance.
pub fn observe_proof_encoding(report: fn(u32)) {
    let _ = proof_progress::OBSERVER.set(report);
}
