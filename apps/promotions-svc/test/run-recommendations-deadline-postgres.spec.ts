import { cleanupDisposablePostgres } from './run-recommendations-deadline-postgres.mjs';

describe('cleanupDisposablePostgres', () => {
  const name = 'g6-promotions-rec-abc123';
  const id = 'abc123';

  it('confirms cleanup when container was already removed by --rm', () => {
    const logs: string[] = [];
    const errors: string[] = [];
    const calls: string[][] = [];
    const docker = (args: string[]) => {
      calls.push(args);
      if (args[0] === 'inspect') {
        throw new Error(
          `Error response from daemon: No such container: ${name}`,
        );
      }
      if (args[0] === 'ps') return '';
      throw new Error(`Unexpected docker call: ${args.join(' ')}`);
    };

    const res = cleanupDisposablePostgres({
      docker,
      name,
      id,
      log: (m) => logs.push(m),
      error: (m) => errors.push(m),
    });

    expect(res).toEqual({ status: 'confirmed', exitCode: 0 });
    expect(logs).toEqual(['DISPOSABLE_POSTGRES_CLEANUP_CONFIRMED']);
    expect(errors).toEqual([]);
    expect(calls.some((c) => c[0] === 'rm')).toBe(false);
  });

  it('fails with non-zero exitCode when docker inspect fails due to daemon error', () => {
    const logs: string[] = [];
    const errors: string[] = [];
    const docker = (args: string[]) => {
      if (args[0] === 'inspect') {
        throw new Error('Cannot connect to the Docker daemon');
      }
      return '';
    };

    const res = cleanupDisposablePostgres({
      docker,
      name,
      id,
      log: (m) => logs.push(m),
      error: (m) => errors.push(m),
    });

    expect(res).toEqual({ status: 'inspect_failed', exitCode: 1 });
    expect(errors).toEqual(['DISPOSABLE_POSTGRES_INSPECT_FAILED']);
    expect(logs).not.toContain('DISPOSABLE_POSTGRES_CLEANUP_CONFIRMED');
  });

  it('does not remove foreign container and fails on ownership mismatch', () => {
    const logs: string[] = [];
    const errors: string[] = [];
    const calls: string[][] = [];
    const docker = (args: string[]) => {
      calls.push(args);
      if (args[0] === 'inspect') return 'different-id';
      return '';
    };

    const res = cleanupDisposablePostgres({
      docker,
      name,
      id,
      log: (m) => logs.push(m),
      error: (m) => errors.push(m),
    });

    expect(res).toEqual({ status: 'ownership_mismatch', exitCode: 1 });
    expect(errors).toEqual(['DISPOSABLE_POSTGRES_OWNERSHIP_MISMATCH']);
    expect(logs).not.toContain('DISPOSABLE_POSTGRES_CLEANUP_CONFIRMED');
    expect(calls.some((c) => c[0] === 'rm')).toBe(false);
  });

  it('fails with non-zero exitCode when docker rm fails', () => {
    const logs: string[] = [];
    const errors: string[] = [];
    const docker = (args: string[]) => {
      if (args[0] === 'inspect') return id;
      if (args[0] === 'rm') throw new Error('permission denied');
      return '';
    };

    const res = cleanupDisposablePostgres({
      docker,
      name,
      id,
      log: (m) => logs.push(m),
      error: (m) => errors.push(m),
    });

    expect(res).toEqual({ status: 'remove_failed', exitCode: 1 });
    expect(errors).toEqual(['DISPOSABLE_POSTGRES_REMOVE_FAILED']);
    expect(logs).not.toContain('DISPOSABLE_POSTGRES_CLEANUP_CONFIRMED');
  });

  it('confirms cleanup when owned container is removed and ps is empty', () => {
    const logs: string[] = [];
    const errors: string[] = [];
    const calls: string[][] = [];
    const docker = (args: string[]) => {
      calls.push(args);
      if (args[0] === 'inspect') return id;
      if (args[0] === 'rm') return name;
      if (args[0] === 'ps') return '';
      throw new Error(`Unexpected docker call: ${args.join(' ')}`);
    };

    const res = cleanupDisposablePostgres({
      docker,
      name,
      id,
      log: (m) => logs.push(m),
      error: (m) => errors.push(m),
    });

    expect(res).toEqual({ status: 'confirmed', exitCode: 0 });
    expect(logs).toEqual(['DISPOSABLE_POSTGRES_CLEANUP_CONFIRMED']);
    expect(errors).toEqual([]);
    expect(calls.some((c) => c[0] === 'rm' && c[2] === name)).toBe(true);
  });
});
