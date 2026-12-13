import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { orchardProofSource } from './orchard-proof-source.mjs';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const crateRoot = join(projectRoot, 'native', 'nito-wallet-crypto-web');
const manifestPath = join(crateRoot, 'Cargo.toml');
const wasmOutputDirectory = join(projectRoot, 'public', 'wasm');

function executableWorks(candidate) {
  if (!candidate || !existsSync(candidate)) return false;
  const probe = spawnSync(candidate, ['--version'], { encoding: 'utf8' });
  return probe.status === 0;
}

function findClangOnWindows() {
  const explicit = process.env.CC_wasm32_unknown_unknown;
  if (executableWorks(explicit)) return explicit;

  const pathProbe = spawnSync('where.exe', ['clang.exe'], { encoding: 'utf8' });
  if (pathProbe.status === 0) {
    const candidate = pathProbe.stdout.split(/\r?\n/u).find(Boolean);
    if (executableWorks(candidate)) return candidate;
  }

  const fixedCandidates = [
    join(
      process.env.ProgramFiles ?? 'C:\\Program Files',
      'Microsoft Visual Studio',
      '2022',
      'BuildTools',
      'VC',
      'Tools',
      'Llvm',
      'x64',
      'bin',
      'clang.exe',
    ),
    join(process.env.ProgramFiles ?? 'C:\\Program Files', 'LLVM', 'bin', 'clang.exe'),
  ];
  for (const candidate of fixedCandidates) {
    if (executableWorks(candidate)) return candidate;
  }

  const ndkRoot = join(
    process.env.LOCALAPPDATA ?? '',
    'Android',
    'Sdk',
    'ndk',
  );
  if (existsSync(ndkRoot)) {
    const versions = readdirSync(ndkRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort((left, right) => right.localeCompare(left, undefined, { numeric: true }));
    for (const version of versions) {
      const candidate = join(
        ndkRoot,
        version,
        'toolchains',
        'llvm',
        'prebuilt',
        'windows-x86_64',
        'bin',
        'clang.exe',
      );
      if (executableWorks(candidate)) return candidate;
    }
  }

  return undefined;
}

const buildEnvironment = { ...process.env };
if (process.platform === 'win32') {
  const clang = findClangOnWindows();
  if (!clang) {
    throw new Error(
      'clang is required to build libsecp256k1 for wasm32. Install LLVM or set CC_wasm32_unknown_unknown.',
    );
  }
  buildEnvironment.CC_wasm32_unknown_unknown = clang;
}

function build(target, profile, name, environment, toolchain = []) {
  const proofCrate = orchardProofSource(crateRoot, target === 'wasm32-wasip1-threads');
  // Rust includes dependency paths in panic locations. The instrumented copy
  // must have the same source name in every checkout, including paths with spaces.
  const rustFlags = environment.CARGO_ENCODED_RUSTFLAGS
    ? environment.CARGO_ENCODED_RUSTFLAGS.split('\x1f')
    : (environment.RUSTFLAGS ?? '').split(/\s+/u).filter(Boolean);
  const compilerEnvironment = { ...environment, CARGO_ENCODED_RUSTFLAGS: [
    ...rustFlags, `--remap-path-prefix=${proofCrate}=/nito/orchard`,
  ].join('\x1f') };
  execFileSync('cargo', [
    ...toolchain, 'build', '--manifest-path', manifestPath, '--target', target,
    '--profile', profile, '--locked', '--features', 'proof-progress',
    '--config', `paths=[${JSON.stringify(proofCrate)}]`,
  ], { cwd: projectRoot, env: compilerEnvironment, stdio: 'inherit' });
  const source = join(crateRoot, 'target', target, profile, 'nito_wallet_crypto_web.wasm');
  const checksum = createHash('sha256').update(readFileSync(source)).digest('hex');
  const baseline = JSON.parse(readFileSync(join(crateRoot, 'wasm-checksum.json'), 'utf8'));
  const expected = target === 'wasm32-unknown-unknown' ? baseline.sha256 : baseline.proverSha256;
  if (baseline.schemaVersion !== 1 || checksum !== expected) {
    throw new Error(`Review the ${name} build and checksum before publishing (${checksum}).`);
  }
  mkdirSync(wasmOutputDirectory, { recursive: true });
  const output = join(wasmOutputDirectory, name);
  copyFileSync(source, output);
  writeFileSync(`${output}.sha256`, `${checksum}  ${name}\n`, 'utf8');
  console.log(`${name}: ${checksum}`);
}

build('wasm32-unknown-unknown', 'release', 'nito_wallet_crypto_web.wasm', buildEnvironment);
build('wasm32-wasip1-threads', 'prover', 'nito_orchard_prover.wasm', {
  ...buildEnvironment,
  CC_wasm32_wasip1_threads: process.env.CC_wasm32_wasip1_threads || buildEnvironment.CC_wasm32_unknown_unknown || 'clang',
  CFLAGS_wasm32_wasip1_threads: '-matomics -mbulk-memory -pthread',
  RUSTFLAGS: '-C link-arg=--export=wasi_thread_start -C link-arg=--max-memory=2147483648',
}, ['+nightly-2026-10-24']);
