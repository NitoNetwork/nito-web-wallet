# NITO Web Wallet

[![Version](assets/version-badge.svg)](package.json)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

NITO Web Wallet is a self-custodial browser wallet for NITO transactions. Wallet secrets are handled locally and are never sent to an application server.

[Open the wallet](https://wallet.nito.network/) · [Self-hosting guide](deploy/README.md)

## Features

- Create or restore 12- and 24-word BIP39 HD wallets with an optional BIP39 passphrase; creation can also include physical dice input.
- Open a deterministic wallet from an email address and password, or import a WIF or hexadecimal private key.
- Receive with Legacy, P2SH, Bech32, or Taproot HD addresses; Taproot is the default.
- Send to multiple recipients, consolidate UTXOs, and attempt RBF cancellation.
- Track spendable, pending, and immature mining balances across supported addresses.
- Choose Mainnet or Testnet before opening the wallet or switch during a session. Locking or reloading resets the choice to Mainnet.
- HD wallets can receive Bech32x payments and send from either balance on Testnet. On Mainnet these controls open at block 1,165,433. The wallet scans from block 1,165,432 to include the first eligible payments and hides Orchard again if the active chain rolls back below 1,165,433. To recover older preview addresses, use the manual address search in Settings.
- Browse UTXOs with owning addresses, address types, confirmations, and local dates.
- When Orchard is active, HD wallets can set a shared thread limit for scanning and proof generation in Settings. Automatic mode uses at most two threads on phones and memory-constrained devices, or up to sixteen on desktop. A manual limit applies to the next scan batch or proof in this session. The wallet can use fewer threads when necessary.
- Use nine interface languages without restarting or rescanning the wallet.

## Installation

### Prerequisites

- Git.
- Node.js 22.13 or newer, with npm.
- Rust and Cargo installed through rustup, with native build tools for your platform.
- Clang/LLVM for WebAssembly compilation on Windows.

### Quick start

```bash
git clone https://github.com/NitoNetwork/nito-web-wallet.git
cd nito-web-wallet
rustup target add wasm32-unknown-unknown
rustup toolchain install nightly-2026-10-24 --profile minimal --target wasm32-wasip1-threads
npm ci
npm run dev
```

Open [http://127.0.0.1:3000](http://127.0.0.1:3000) in your browser. The `dev` command builds the application and starts the local server; it does not provide hot reload. Stop the server and rerun the command after source changes.

## Build & Deployment

The shared-memory proof worker uses Zakura Orchard 2.1.0 and Halo2 2.2.0 with the Nito Orchard v2 circuit. The portable wallet module uses Orchard 0.15.0 for scanning and as a fallback prover. Keep the locked circuit versions and verify generated transactions with Nito Core before changing either dependency. The progress bar shows completed proof stages. Stages can take different amounts of time.

```bash
npm run build
npm start
```

The build produces a self-contained Node.js release in `dist/standalone`. The server defaults to `127.0.0.1:3000`; `HOST` and `PORT` can override the listener.

For public hosting, use HTTPS and keep the application behind a reverse proxy. Follow the [self-hosting guide](deploy/README.md) for the Nginx and systemd templates, required security headers, and artifact verification.

## Testing

Run the complete local validation suite:

```bash
npm run check
```

This checks version consistency, Rust/WASM, TypeScript, lint, tests, the production build, and deployment integrity. Before publishing a release, also verify the reproducible build and audit both the complete and production dependency graphs:

```bash
npm run build:reproducible
npm audit
npm run audit:production
```

## Security

On the first unlock, choose whether this browser profile may keep an encrypted sync cache. The choice applies to all wallets in the profile for 180 days. Each wallet and network has its own encryption key derived locally from the wallet secret. The wallet verifies the chain and live subscriptions before reusing confirmed data. You can continue without a cache, including on shared devices.

Use **Settings → Encrypted local cache** to check the last saved blocks, rebuild this wallet on the current network, or disable and erase all Web Wallet caches in this profile. You can also erase them from **Privacy and local cache** on the access screen. Erasure leaves funds intact. The browser may discard local data at any time.

The cache does not replace a backup. The app never saves the recovery phrase, BIP39 passphrase, email, password, spending keys or viewing keys in persistent storage. The browser keeps lock preferences and the cache choice separately. See [browser storage and privacy](docs/SECURITY.md#browser-storage) for data, retention and network exposure.

Use a trusted device and keep recovery phrases and BIP39 passphrases backed up exactly, separately, and offline. Browser extensions, injected scripts, or a compromised device can expose wallet secrets. Read the [security model](docs/SECURITY.md) before using real funds, and follow the [security policy](SECURITY.md) to report vulnerabilities privately.

## Documentation

- [Architecture](docs/ARCHITECTURE.md)
- [Self-hosting](deploy/README.md)
- [Maintenance and versioning](docs/MAINTAINING.md)
- [Changelog](CHANGELOG.md)

## License

Released under the [MIT License](LICENSE).
