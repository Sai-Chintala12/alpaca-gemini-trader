import { setTimeout as sleep } from 'node:timers/promises';
import type { Logger } from 'pino';

type Hook = () => void | Promise<void>;

// Windows: Ctrl+Break is SIGBREAK, closing the console is SIGHUP
const SIGNALS: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'];

export class Shutdown {
  private hooks: { name: string; fn: Hook }[] = [];
  private stopping = false;
  private keepAlive: NodeJS.Timeout | undefined;

  constructor(
    private log: Logger,
    private timeoutMs = 15_000,
  ) {}

  // hooks run in reverse order of registration
  add(name: string, fn: Hook): void {
    this.hooks.unshift({ name, fn });
  }

  install(): void {
    this.keepAlive = setInterval(() => this.log.debug('alive'), 60_000);
    for (const sig of SIGNALS) process.on(sig, () => void this.run(sig));
    process.on('uncaughtException', (err) => this.fail(err));
    process.on('unhandledRejection', (err) => this.fail(err));
  }

  async run(reason: string, code = 0): Promise<void> {
    // repeat signals are ignored so a second Ctrl+C can't abort the cancels
    if (this.stopping) return;
    this.stopping = true;
    this.log.info({ reason }, 'shutting down');

    for (const { name, fn } of this.hooks) {
      const ac = new AbortController();
      try {
        await Promise.race([
          fn(),
          sleep(this.timeoutMs, undefined, { signal: ac.signal }).then(() => {
            throw new Error('timed out');
          }),
        ]);
      } catch (err) {
        this.log.error({ err, hook: name }, 'shutdown hook failed');
        code = 1;
      } finally {
        ac.abort();
      }
    }
    clearInterval(this.keepAlive);
    process.exitCode = code;
  }

  private fail(err: unknown): void {
    this.log.fatal({ err }, 'unhandled error');
    void this.run('crash', 1);
  }
}
