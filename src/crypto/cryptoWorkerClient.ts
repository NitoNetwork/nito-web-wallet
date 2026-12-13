import { NitoCryptoError } from './wasmAbi';
import { beginOrchardWork, clearOrchardThreadSettings, currentOrchardThreads } from './orchardThreadSettings';
// oxlint-disable-next-line import/default -- Vite exposes a Worker constructor for ?worker imports.
import CryptoWorkerConstructor from './crypto.worker?worker';
import {
  isCryptoWorkerResponse,
  isCryptoWorkerProgress,
  extraProofTimeMs,
  type CryptoWorkerCommand,
  type CryptoWorkerResultByCommand,
  type CryptoWorkerResponse,
} from './workerProtocol';

const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
// A first proof or a new limit may require compilation, smaller worker pools and a
// fresh proving key before the proof's own watchdog starts.
const PROVER_STARTUP_ALLOWANCE_MS = 110_000;

function usesOrchardProver(command: CryptoWorkerCommand) {
  return command.type === 'buildOrchardSpend' || command.type === 'openConsolidationProvers' ||
    (command.type === 'signPsbt' && command.shield !== undefined);
}

type CommandOfType<T extends CryptoWorkerCommand['type']> = Extract<
  CryptoWorkerCommand,
  { type: T }
>;

type PendingRequest = {
  work?: ReturnType<typeof beginOrchardWork>;
  resolve(value: unknown): void;
  reject(reason: unknown): void;
  timeout: ReturnType<typeof setTimeout>;
  proofDeadline: number;
  onProgress?: (percent: number) => void;
};

export type WorkerLike = Pick<
  Worker,
  'addEventListener' | 'postMessage' | 'removeEventListener' | 'terminate'
>;

export class CryptoWorkerClient {
  private worker: WorkerLike | undefined;

  private readonly pending = new Map<string, PendingRequest>();

  private readonly handleMessage = (event: MessageEvent<unknown>) => {
    if (isCryptoWorkerProgress(event.data)) {
      this.pending.get(event.data.id)?.onProgress?.(event.data.percent);
      return;
    }
    if (!isCryptoWorkerResponse(event.data)) return;
    const response: CryptoWorkerResponse = event.data;
    const pending = this.pending.get(response.id);
    if (!pending) return;
    clearTimeout(pending.timeout);
    this.pending.delete(response.id);
    pending.work?.finish(response.ok ? response.proofThreads : undefined);
    if (response.ok) {
      pending.resolve(response.result);
    } else {
      pending.reject(new NitoCryptoError(response.error.code, response.error.message));
    }
  };

  private readonly handleWorkerFailure = (event: Event) => {
    const detail =
      event instanceof ErrorEvent && event.message
        ? ` ${event.message}${event.filename ? ` (${event.filename}:${event.lineno})` : ''}`
        : ` Event: ${event.type}.`;
    this.rejectAll(
      new NitoCryptoError(
        'CRYPTO_WORKER_TERMINATED',
        `The cryptographic worker stopped unexpectedly.${detail}`,
      ),
    );
    this.destroyWorker();
  };

  constructor(
    private readonly createWorker: () => WorkerLike = () =>
      new CryptoWorkerConstructor({
        name: 'nito-wallet-crypto',
      }),
    private readonly timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  ) {}

  async request<T extends CryptoWorkerCommand['type']>(
    command: CommandOfType<T>,
    onProgress?: (percent: number) => void,
  ): Promise<CryptoWorkerResultByCommand[T]> {
    const worker = this.ensureWorker();
    const id = crypto.randomUUID();
    return new Promise<CryptoWorkerResultByCommand[T]>((resolve, reject) => {
      const now = Date.now();
      const signing = command.type === 'buildOrchardSpend' || (command.type === 'signPsbt' && usesOrchardProver(command));
      const extra = extraProofTimeMs(command) + (signing ? PROVER_STARTUP_ALLOWANCE_MS : 0);
      const proofDeadline = extra ? now + this.timeoutMs + extra : 0;
      // The serial fallback also runs reader commands on the prover's thread.
      let deadline = Math.max(now + this.timeoutMs, proofDeadline);
      for (const active of this.pending.values()) deadline = Math.max(deadline, active.proofDeadline);
      const timeout = setTimeout(() => {
        const timeoutError = new NitoCryptoError(
          'CRYPTO_WORKER_TIMEOUT',
          'Cryptographic operation timed out.',
        );
        this.rejectAll(timeoutError);
        this.destroyWorker();
      }, deadline - now);
      const work = usesOrchardProver(command) ? beginOrchardWork() : undefined;
      this.pending.set(id, {
        work,
        resolve: (value) => resolve(value as CryptoWorkerResultByCommand[T]),
        reject,
        timeout,
        proofDeadline,
        onProgress,
      });
      try {
        const request: CryptoWorkerCommand = command;
        if (request.type === 'scanOrchardBatch') {
          worker.postMessage({ id, command, proofThreads: currentOrchardThreads() }, [request.actions.buffer]);
        } else {
          worker.postMessage({ id, command, ...(work && { proofThreads: work.threads }) });
        }
      } catch (error) {
        clearTimeout(timeout);
        this.pending.delete(id);
        work?.finish();
        reject(error);
      }
    });
  }

  dispose(): void {
    this.rejectAll(new NitoCryptoError('CRYPTO_WORKER_TERMINATED', 'The cryptographic worker closed.'));
    this.destroyWorker();
    clearOrchardThreadSettings();
  }

  private ensureWorker(): WorkerLike {
    if (this.worker) return this.worker;
    const worker = this.createWorker();
    worker.addEventListener('message', this.handleMessage);
    worker.addEventListener('error', this.handleWorkerFailure);
    worker.addEventListener('messageerror', this.handleWorkerFailure);
    this.worker = worker;
    return worker;
  }

  private destroyWorker(): void {
    if (!this.worker) return;
    this.worker.removeEventListener('message', this.handleMessage);
    this.worker.removeEventListener('error', this.handleWorkerFailure);
    this.worker.removeEventListener('messageerror', this.handleWorkerFailure);
    this.worker.terminate();
    this.worker = undefined;
  }

  private rejectAll(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timeout);
      pending.work?.finish();
      pending.reject(error);
    }
    this.pending.clear();
  }
}
