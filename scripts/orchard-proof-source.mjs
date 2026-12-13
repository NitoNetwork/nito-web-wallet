import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

const digest = data => createHash('sha256').update(data).digest('hex');

// Inject callbacks at completed phases on the prover's calling thread. Rayon
// helpers have no message port. Never alter the transcript or any arithmetic.
function observeStages(target, observer) {
  const prover = join(target, 'src', 'plonk', 'prover.rs');
  const input = readFileSync(prover, 'utf8');
  const milestones = [
    'let mut witnesses = instances',
    'let prepare_instance_polynomials = || {',
    'let mut advice = Vec::with_capacity(prepared_advice.len());',
    'let theta: ChallengeTheta<_> = transcript.squeeze_challenge_scalar();',
    'let beta: ChallengeBeta<_> = transcript.squeeze_challenge_scalar();',
    'let mut lookup_product_tasks = Vec::with_capacity(circuit_count * lookup_count);',
    'let y: ChallengeY<_> = transcript.squeeze_challenge_scalar();',
    'let (vanishing, prepared_plan) = vanishing.construct_quotient(',
    'let x: ChallengeX<_> = transcript.squeeze_challenge_scalar();',
    'let evaluations = polynomial_evaluator.evaluate(&queries);',
    'multiopen::create_proof(params, rng, transcript, instances).map_err(|_| Error::Opening)',
  ];
  // The wrapper reports the final stage only once create_proof succeeds.
  let output = '';
  let cursor = 0;
  for (const [index, marker] of milestones.entries()) {
    const position = input.indexOf('    ' + marker);
    if (position < cursor || input.split(marker).length !== 2) {
      throw new Error('Review the Zakura Halo2 proof observer for this version.');
    }
    output += input.slice(cursor, position) + `    completed_proof_stage(${index + 1}, ${milestones.length + 1});\n`;
    cursor = position;
  }
  writeFileSync(prover, output + input.slice(cursor) + '\n' + observer);
}

function observeEncoding(target, writer) {
  const circuit = join(target, 'src', 'circuit.rs');
  const input = readFileSync(circuit, 'utf8');
  const begin = 'let mut transcript = Blake2bWrite::<_, vesta::Affine, _>::init(vec![]);\n        plonk::create_proof(';
  const end = 'Ok(Proof(transcript.finalize()))';
  for (const marker of ['impl Proof {', begin, end]) {
    if (input.split(marker).length !== 2) throw new Error('Review the Orchard proof observer for this version.');
  }
  writeFileSync(circuit, input.replace('impl Proof {', writer + '\nimpl Proof {')
    .replace(begin, begin.replace('vec![]', 'proof_progress::Writer::new(Self::expected_proof_size(circuits.len()))'))
    .replace(end, 'Ok(Proof(transcript.finalize().bytes))'));
}

export function orchardProofSource(crateRoot, threaded) {
  const manifest = join(crateRoot, 'Cargo.toml');
  const lock = readFileSync(join(crateRoot, 'Cargo.lock'), 'utf8');
  const crate = threaded ? 'zakura-halo2-proofs' : 'orchard';
  const packages = lock.matchAll(/\[\[package\]\]\s+name = "([^"]+)"\s+version = "([^"]+)"\s+source = "registry\+[^"]+"\s+checksum = "([a-f0-9]{64})"/gu);
  const pins = [...packages].filter(match => match[1] === crate);
  if (pins.length !== 1) throw new Error(`Missing or ambiguous registry checksum for ${crate}.`);
  const [, , version, checksum] = pins[0];
  const writer = readFileSync(join(crateRoot, threaded ? 'proof-stages.rs' : 'proof-progress.rs'), 'utf8').replaceAll('\r\n', '\n');
  const name = `${crate}-${version}`;
  const cache = join(crateRoot, 'target', 'proof-source');
  const target = join(cache, digest(checksum + writer + readFileSync(new URL(import.meta.url), 'utf8').replaceAll('\r\n', '\n')), name);
  if (existsSync(join(target, 'Cargo.toml'))) return target;

  const metadata = JSON.parse(execFileSync('cargo', ['metadata', '--manifest-path', manifest, '--format-version=1', '--locked'], { maxBuffer: 32 * 1024 * 1024 }));
  const pkg = metadata.packages.find(p => p.name === crate && p.version === version && p.source?.startsWith('registry+'));
  if (!pkg) throw new Error(`Cannot locate the locked ${crate} crate.`);
  const registry = dirname(dirname(pkg.manifest_path));
  const archive = join(dirname(dirname(registry)), 'cache', basename(registry), name + '.crate');
  if (digest(readFileSync(archive)) !== checksum) throw new Error(`${crate} archive checksum mismatch.`);
  mkdirSync(cache, { recursive: true });
  const staging = mkdtempSync(join(cache, 'extract-'));
  try {
    execFileSync('tar', ['-xf', archive, '-C', staging]);
    if (threaded) observeStages(join(staging, name), writer);
    else observeEncoding(join(staging, name), writer);
    try {
      renameSync(staging, dirname(target));
    } catch (error) {
      if (!existsSync(join(target, 'Cargo.toml'))) throw error;
    }
  } finally {
    // Only the unique scratch directory created above can remain after a failed or competing build.
    rmSync(staging, { recursive: true, force: true });
  }
  return target;
}
