# Architecture

## Runtime boundaries

The React interface owns transient view state only. A dedicated Web Worker owns wallet sessions and calls the Rust/WASM cryptographic core for mnemonic generation, key derivation, address derivation, and PSBT signing. Once a wallet session is opened, recovery phrases, optional BIP39 passphrases, and private keys are held in the Worker's encrypted, ephemeral session vault. Electrum clients run outside the Worker and receive public addresses and signed transactions, never wallet secrets.

No backend account, server-side wallet database or remote storage service is required.

## Wallet sources

The wallet supports three sources:

1. BIP39 HD wallets with 12-word or 24-word recovery phrases and an optional BIP39 passphrase.
2. Deterministic email wallets derived locally from an exact email and password pair.
3. A single WIF or hexadecimal private key.

HD discovery covers receiving and change branches for BIP44, BIP49, BIP84, and BIP86. Mainnet scans accounts 0 and 1. Testnet scans coin type 1, account 0. A manual search can recover older Testnet preview addresses on coin type 0, accounts 0 and 1. Single-key wallets cover Legacy, P2SH, and Bech32 addresses for the same scalar.

## Synchronization

The initial HD synchronization proves address discovery with a gap limit of 20 unused addresses. An address with transaction history is considered used even when its balance is zero. The first balance is published only after all required sequences have completed successfully.

During an unlocked session, Electrum address subscriptions update known addresses. A newly used address extends HD discovery only when necessary. New block notifications refresh pending transactions and immature coinbase outputs without repeating a complete HD scan.

### Negotiated Electrum transports

The client validates the genesis hash and reads two optional fields from `server.features` on each connection. A legacy server needs no upgrade to serve this wallet. The features are independent.

- `nito_scripthash_subscribe_many: 20` enables `blockchain.nito.scripthash.subscribe_many` for up to 20 distinct transparent script hashes per request, with at most two batches in flight. Listeners are installed before sending. Each reply must echo every hash in order with an explicit status. Only a valid null status may establish initial emptiness. Previously used addresses are reconciled as before. Later notifications still use `blockchain.scripthash.subscribe`.
- `nito_orchard_compact_v3: true` enables `blockchain.nito.private.v3.get_compact_range`. Only the transport for confirmed public actions changes. State, witnesses and unconfirmed transactions use v2. Both networks use this path subject to the existing activation rules.

The wallet binds each range to the tip from `get_state`, requests at most 1,000 blocks, then advances by the returned complete blocks. The server packs one Base64 string per block. Each 185-byte record contains the version (1 byte), absolute commitment index (4 bytes, little-endian), display-order txid (32), nullifier (32), commitment (32), ephemeral key (32) and compact ciphertext (52). Empty blocks carry an empty string. The wallet verifies lengths, indices, parent links and the double-SHA256 hash of the supplied terminal header. It separately reads the anchor header at the start and end of the scan. These checks do not independently prove a single server returned complete history.

For confirmed actions, v3 decodes directly into bytes. The v2 fallback decodes its hex fields once. Both paths transfer owned batches of up to 512 records (148 bytes each) to the crypto worker. Heights and txids stay in compact arrays until the reader reports a related position. The network encoding is unchanged.

The scan samples the session's proof thread limit at each batch. The reader counts as one lane and can share its compiled portable WASM module and read-only Orchard context with dedicated local workers over private channels. No signing secret is passed to these workers. Small batches run on the reader alone. Only trial decryption runs in parallel. One reader applies results in chain order, detects duplicate spends using exact 32-byte nullifiers in small sorted pages, updates witnesses and checks each page root. If a helper fails before commit, the intact batch runs locally in series. A failed commit or root check stops the scan. Helpers terminate on completion, inactivity or session teardown. Only the optional encrypted checkpoints described below can persist scan state.

An unadvertised capability or a method-not-found response uses the older transport. Malformed results, mismatched anchors and partial responses cannot establish a fresh balance. Neither transport sends Orchard viewing keys. A server still sees the client's network connection and transparent script subscriptions.

### Encrypted local checkpoints

The worker obtains domain-separated input from the normalized BIP39 seed, including any passphrase, or the scalar and compression mode of a single key. An email wallet and its equivalent recovery phrase use the same seed. A single PBKDF2-SHA512 block (220,000 iterations) binds that input to the format, network genesis and a random public profile salt. Independent segments supply the 256-bit AES key and a 128-bit opaque record namespace. The worker imports the key as non-extractable and clears temporary byte buffers. Each record uses a fresh 96-bit random IV and authenticates its context, purpose and random revision with AES-GCM.

The IndexedDB store commits a new encrypted manifest, immutable page records and removals atomically. A grant check protects against revoked tabs. A revision check prevents concurrent writers from resurrecting an erased or superseded snapshot. Rebuilding one wallet leaves random revision markers to reject old writes. Full erasure clears the store including its grant. Locking destroys the session worker.

On startup the wallet derives addresses and subscribes as usual. It can reuse a confirmed transparent row after validating its block and current Electrum status. The status was computed from the server-ordered transaction history before UI sorting. The wallet rechecks outputs and recomputes confirmations and totals.

Orchard retains up to three authenticated checkpoints. The reader rebuilds a pruned witness tree and verifies the root. Only the directory of nullifier pages is needed at startup. Each subsequent batch authenticates the pages needed for both spends and newly detected receipts before committing. A missing page forces a fresh scan. Unchanged pages are shared between checkpoints. An empty extension can update the anchor without rewriting the frontier. Long initial scans publish intermediate checkpoints at verified page boundaries. The mempool is read afresh.

The per-record plaintext limit is 16 MiB. The page directory is capped at 60,000 entries per checkpoint. Storage limits and write conflicts disable persistence for the session while network synchronization remains available. See the [security model](SECURITY.md#browser-storage) for retention, erasure and privacy.

### UTXO details

The My funds tab lists transparent UTXOs and, when available, Orchard notes. The UTXO list includes pending outputs and immature mining rewards from the synchronized wallet snapshot. Confirmations follow the existing block subscription. For transparent outputs, the confirmed date comes from the block timestamp. The pending date records when this browser session first saw the transaction. Dates use the browser's time zone, and missing dates are shown as unavailable.

Block headers are fetched with bounded concurrency and cached only in memory, shared across outputs from the same block. Pagination displays five outputs per page. The Orchard view lists pending receipts (including change) and confirmed spendable notes, excluding inputs reserved by a pending payment. Only confirmed notes can fund a spend. A pool switch appears when both lists contain entries. Changing pages or interface language does not request another wallet scan.

## Transactions

For transparent payments the wallet previews the amount and fee, then signs using the owner and derivation metadata for each selected UTXO. Testnet payments default to transparent inputs. A Bech32x recipient adds an Orchard output to the same transaction. The proof binds the transparent inputs and outputs, and each input signature commits to the Orchard effects. Change returns to the transparent wallet. Selecting Orchard keeps the draft and spends confirmed private notes. Up to 20 transparent or Bech32x recipients share one transaction. The quote accounts for each output and for private change at the automatic or manually selected fee rate. For Orchard, a funded session preloads the public proving key in a dedicated browser worker. The unsigned preview uses the fee rate shown in the form. Signing after review generates the proof and checks the selected inputs. Broadcasting requires a separate confirmation. A version 3 private payment can be replaced before confirmation by spending the same notes back to an internal Orchard address with a higher fee. Both paths verify the transaction ID returned by Electrum against the locally calculated ID.

Ordinary payments compare the default funding selection, its largest-first fallback, and each individually sufficient UTXO. The baseline is the lowest estimated total miner fee (including discarded dust), with ties resolved by input count and total input value. A more proportionate selection may cost up to 25% extra, rounded down and capped at 1,000 nitoshis (0.00001 NITO). This budget is fixed against the cheapest quote, never increased as candidates are considered. Eligible alternatives cannot increase input count or total input value relative to the baseline; they are ranked by input count, then total input value, then fee. This favors a smaller sufficient UTXO across address families when the additional cost is small, without blindly accumulating small outputs or paying excessive fees.

Script-specific input and change costs are calculated by the transaction library. The search is bounded, not an exhaustive subset optimizer or a reproduction of Bitcoin Core coin selection. Preview and signing use the same deterministic policy and display the full selected fee, with no additional network requests. Pending and immature outputs remain ineligible; MAX and consolidation retain their existing funding strategy, and RBF retains the original inputs.

Accepted broadcasts are projected into the in-memory snapshot immediately and reconciled with Electrum. RBF cancellation tracks both competing transactions: the dialog confirms the replacement when it wins, or reports failure and links to the original transaction when the original confirms first.

### Automatic change

Payment change uses the highest-priority supported recipient address family: Taproot, Bech32, P2SH, then Legacy. Mixed-recipient payments use the first matching family in that order, restricted to the families the wallet can sign. The choice depends on recipient types, not the types of the spent inputs.

HD wallets derive a fresh internal change address in the selected account. Single-key wallets use the matching address of the imported key and exclude Taproot. The choice is included in fee estimation and the unsigned preview and remains unchanged when signing.

Consolidation and RBF cancellation have no external recipients to match: these self-transfers retain internal Taproot returns for HD wallets and Bech32 returns for single-key wallets. Receiving addresses are unchanged.

## Build output

The build produces a standalone Node.js server, immutable static assets, a Rust/WASM module, and an artifact checksum manifest. Runtime responses apply restrictive security headers and disable application caching.
