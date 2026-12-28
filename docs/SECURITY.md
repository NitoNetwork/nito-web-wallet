# Security Model

## Accepted wallet sources

The wallet accepts 12-word and 24-word BIP39 phrases with an optional BIP39 passphrase, NITO mainnet WIF keys, 32-byte hexadecimal private keys, and deterministic email/password pairs. XPRV input is intentionally unsupported.

Email and password input is local derivation, not remote authentication. Any change in capitalization, whitespace, or characters can produce a different wallet. Weak credential pairs may be vulnerable to offline guessing.

## Secret boundary

Sensitive form values are sent directly to a dedicated Web Worker. Rust/WASM validates wallet material, applies the BIP39-required Unicode NFKD normalization to passphrases, derives addresses, and signs PSBTs inside that Worker. A different passphrase intentionally derives a different valid wallet.

Unlocked recovery phrases, optional BIP39 passphrases, and private keys are stored in AES-256-GCM in-memory vaults under non-extractable Web Crypto keys. The Worker decrypts them only for the duration of an authorized operation and clears mutable buffers afterwards. Deterministic email wallets use a password-derived encryption key, and recovery phrase display requires the original password again.

Generated recovery phrases are shown only on the backup screen. Moving to verification removes the phrase from the interface and returning to that screen is not possible. Leaving the page, changing windows during creation, locking the wallet, reaching an inactivity limit, or exceeding the configured background limit terminates the Worker and returns to wallet access.

JavaScript strings are immutable, so a browser cannot guarantee immediate physical erasure of every previous string allocation. Removing references, clearing mutable buffers, encrypting in-memory secrets, and terminating the Worker reduce exposure but do not make a compromised runtime trustworthy.

## Browser storage

At the first unlock the wallet asks whether to keep encrypted checkpoints in this browser profile. Until enabled, synchronization runs in memory. The wallet remembers acceptance or refusal for 180 days in local storage, alongside the existing lock preferences. This choice applies to every wallet on this site in the same profile. A random public value identifies the storage permission and salts key derivation. It cannot decrypt a cache. HTTP responses continue to use `Cache-Control: no-store`.

When enabled, IndexedDB holds encrypted confirmed transparent histories and unspent outputs, including public source transaction data needed for legacy inputs. For Orchard it holds chain checkpoints, a pruned tree, unspent notes, used indices, transaction origins and a paged index of public nullifiers. Record counts, opaque identifiers, sizes and changes may be observable to someone with access to the profile. The wallet never persists credentials, recovery phrases, BIP39 passphrases, spending or viewing keys, pending transactions, signing requests, proofs or drafts. No cache or decryption key is uploaded.

The session worker derives a separate non-extractable AES-256-GCM key for each wallet, network, profile salt and format. No second password is needed. A weak wallet secret can be guessed offline by someone with a copy of the cache. Use a trusted device. Anyone with access to an unlocked session can see wallet activity. The cache cannot restore access to a wallet.

Encrypted records survive lock and sign-out until cleared by you or the browser. The 180-day choice expiry prompts again and does not erase the records. Private browsing, operating system pressure or site-data clearing can remove them earlier. **Rebuild cache** discards the current wallet's checkpoints on this network and starts a fresh scan. **Disable and clear** clears all Web Wallet checkpoints and revokes access in this profile, including other wallets and networks. This is also available on the access screen. Removal cannot erase external copies or guarantee physical erasure on disk. Keep offline backups.

The web host receives normal web requests. Electrum servers can observe network addresses, transparent script hashes, requested ranges and transaction broadcasts. They can infer activity from request timing. The wallet makes no promise that infrastructure operators discard connection logs. Orchard trial decryption and viewing keys stay on the device.

## Synchronization integrity

The dashboard is unavailable until the initial Electrum scan completes. HD discovery treats non-empty history as usage even when the current balance is zero and requires 20 consecutive unused addresses per covered sequence.

Electrum read failures, inconsistent balance and UTXO data, reorganization signals, and disconnections prevent a stale snapshot from being used for spending. Address subscriptions update known addresses, and new block notifications refresh pending transactions and immature coinbase outputs. A normal block does not trigger a complete HD discovery scan.

On Testnet and after Mainnet activation, the Worker reconstructs the Orchard commitment root and decrypts notes locally. The Electrum index supplies compact history and chain data. The wallet checks the live tip and revalidates the saved block before resuming. It verifies the reconstructed root, scans the remaining blocks and refreshes the mempool independently. A pending receipt becomes spendable after confirmation. A corrupt cache or an invalidated anchor causes a retry from an earlier checkpoint or a full scan. An unavailable store allows an in-memory scan. These checks do not provide independent verification of a dishonest server's entire history.

Transparent addresses are derived again. The wallet reuses a confirmed row only after a matching live subscription status and a successful check of the saved block. A mismatch or pending change requires fresh server data. Neither balance is made spendable solely from storage.

Bech32x receiving addresses and their QR codes remain hidden until the user confirms the notice. This confirmation lasts for one visit and resets when the wallet locks, closes, reloads or switches networks.

## Transaction safety

The wallet displays a payment preview before broadcast. The crypto worker verifies input ownership, derivation paths, scripts, and amounts. For Orchard, the worker prepares the proof and signature before the user confirms broadcast.

RBF cancellation signs a competing transaction using the same inputs and a higher fee. It remains an attempt until one transaction confirms. The wallet tracks both candidates and reports whether the replacement or the original transaction won.

## Out-of-scope threats

A malicious browser extension, same-origin script injection, compromised browser, operating system, or device can capture input or memory during an unlocked session. Use a dedicated trusted browser profile and keep recovery material offline.
