import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { spawn, spawnSync, put } = vi.hoisted(() => ({ spawn: vi.fn(), spawnSync: vi.fn(), put: vi.fn() }));

vi.mock('node:child_process', () => ({ spawn, spawnSync }));
vi.mock('../../src/common/logger.js', () => ({ Logger: { put } }));

const { runPythonTool, pythonSandboxAvailable } = await import('../../src/bot/dot_function/chat_tools/runPython.js');

const ctx = {
  message: { channel: { id: 'channel' } },
  authorId: 'user',
  guildId: 'guild',
} as unknown as Parameters<typeof runPythonTool.handler>[1];

class FakeProcess extends EventEmitter {
  stdin = new PassThrough();
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  kill = vi.fn(() => this.emit('close', null));
}

let procs: FakeProcess[];

async function run(args: Record<string, unknown>) {
  const result = await runPythonTool.handler(args, ctx);
  if (typeof result !== 'string') throw new Error('expected a text result');
  return JSON.parse(result);
}

/** コードを実行し、コンテナが指定した出力と終了コードで終わったことにする */
async function runWith(exitCode: number, stdout = '', stderr = '') {
  const result = run({ code: 'code' });
  const proc = procs[procs.length - 1];
  if (stdout) proc.stdout.emit('data', Buffer.from(stdout));
  if (stderr) proc.stderr.emit('data', Buffer.from(stderr));
  proc.emit('close', exitCode);
  return result;
}

beforeEach(() => {
  vi.useFakeTimers();
  procs = [];
  put.mockReset();
  spawnSync.mockReset();
  spawn.mockReset().mockImplementation(() => {
    const proc = new FakeProcess();
    procs.push(proc);
    return proc;
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('pythonSandboxAvailable', () => {
  it('イメージがあるときだけ true を返す', () => {
    spawnSync.mockReturnValueOnce({ status: 0 });
    spawnSync.mockReturnValueOnce({ status: 1 });
    // podman が入っていない
    spawnSync.mockReturnValueOnce({ status: null, error: new Error('ENOENT') });

    expect(pythonSandboxAvailable()).toBe(true);
    expect(pythonSandboxAvailable()).toBe(false);
    expect(pythonSandboxAvailable()).toBe(false);
  });
});

describe('run_python', () => {
  it('コードを標準入力で渡し、出力を返す', async () => {
    const result = run({ code: 'print("みかん")' });
    procs[0].stdout.emit('data', Buffer.from('みかん\n'));
    procs[0].emit('close', 0);

    expect(await result).toEqual({ exit_code: 0, stdout: 'みかん\n' });
    expect(procs[0].stdin.read().toString()).toBe('print("みかん")');
    expect(spawn.mock.calls[0][1].join(' ')).not.toContain('みかん');
  });

  it('隔離された使い捨てのコンテナで実行する', async () => {
    await runWith(0);

    const [command, args] = spawn.mock.calls[0];
    expect(command).toBe('podman');
    expect(args).toEqual(
      expect.arrayContaining([
        '--rm',
        '--pull=never',
        '--network=none',
        '--http-proxy=false',
        '--read-only',
        '--cap-drop=all',
        '--security-opt=no-new-privileges',
        '--user=65534:65534',
        '--timeout=10',
        '--memory=256m',
        '--memory-swap=256m',
        '--cpus=1',
        '--pids-limit=64',
      ])
    );
    // ホストのディレクトリや環境変数を渡していない
    expect(args.filter((a: string) => /^(-v|-e|--volume|--mount|--env|--privileged)/.test(a))).toEqual([]);
  });

  it('例外の内容を返す', async () => {
    expect(await runWith(1, '1\n', 'ZeroDivisionError: division by zero\n')).toEqual({
      exit_code: 1,
      stdout: '1\n',
      stderr: 'ZeroDivisionError: division by zero\n',
    });
  });

  it('正常に終わったのに出力が空なら、print() を使うよう伝える', async () => {
    expect(await runWith(0)).toEqual({ exit_code: 0, stdout: '', note: '出力が空です。print()を使ってください' });
    expect(await runWith(0, '1\n')).not.toHaveProperty('note');
    expect(await runWith(1, '', 'Error')).not.toHaveProperty('note');
    expect(await runWith(137)).not.toHaveProperty('note');
  });

  it('長い標準出力は先頭を、標準エラー出力は末尾を残す', async () => {
    const result = await runWith(1, 'a'.repeat(9000), 'b'.repeat(3000) + 'Error');

    expect(result.stdout).toBe('a'.repeat(8000));
    expect(result.stdout_truncated).toBe(true);
    expect(result.stderr).toHaveLength(2000);
    expect(result.stderr.endsWith('bError')).toBe(true);
  });

  it('時間切れを、sys.exit(255) と区別して返す', async () => {
    expect((await runWith(255)).error).toBeUndefined();

    const result = run({ code: 'while True: pass' });
    vi.advanceTimersByTime(10_500);
    procs[1].emit('close', 255);
    expect((await result).error).toBe('killed: timed out after 10 seconds');
  });

  it('メモリの上限を超えたことを返す', async () => {
    expect((await runWith(137)).error).toBe('killed: probably exceeded the memory limit (256MB)');
  });

  it('出力が多すぎたらコンテナを止める', async () => {
    const result = run({ code: 'while True: print(1)' });
    const name = spawn.mock.calls[0][1].find((a: string) => a.startsWith('--name=')).slice('--name='.length);
    procs[0].stdout.emit('data', Buffer.alloc(1024 * 1024 + 1, '1'));
    procs[0].stdout.emit('data', Buffer.alloc(1024, '1'));
    procs[0].emit('close', 137);

    expect(await result).toMatchObject({ error: 'killed: too much output', stdout_truncated: true });
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(spawn.mock.calls[1].slice(0, 2)).toEqual(['podman', ['kill', name]]);
  });

  it('podman が応答しなければ待つのをやめる', async () => {
    const result = run({ code: 'a' });
    vi.advanceTimersByTime(20_000);

    expect(procs[0].kill).toHaveBeenCalledWith('SIGKILL');
    expect((await result).error).toBe('killed: timed out after 10 seconds');
  });

  it('コンテナを起動できないときは、詳細をログにだけ残す', async () => {
    expect(await runWith(125, '', 'Error: /home/user/secret')).toEqual({ error: 'failed to start the sandbox' });
    expect(put.mock.calls[1][0].message).toEqual(['Error: /home/user/secret']);

    const result = run({ code: 'a' });
    procs[1].emit('error', new Error('spawn podman ENOENT'));
    expect(await result).toEqual({ error: 'failed to start the sandbox' });
  });

  it('標準入力への書き込みに失敗しても落ちない', async () => {
    const result = run({ code: 'a' });
    procs[0].stdin.emit('error', new Error('EPIPE'));
    procs[0].emit('close', 0);
    expect(await result).toMatchObject({ exit_code: 0 });
  });

  it('同時に実行できるのは 4 つまで', async () => {
    const results = [1, 2, 3, 4].map(() => run({ code: 'a' }));
    expect((await run({ code: 'a' })).error).toBe('too many executions in progress, try again later');
    expect(spawn).toHaveBeenCalledTimes(4);

    procs.forEach((p) => p.emit('close', 0));
    await Promise.all(results);
    expect(await runWith(0)).toMatchObject({ exit_code: 0 });
  });

  it('コードが空なら実行しない', async () => {
    expect(await run({ code: ' ' })).toEqual({ error: 'code is required' });
    expect(await run({})).toEqual({ error: 'code is required' });
    expect(spawn).not.toHaveBeenCalled();
  });

  it('誰が何を実行したかをログに残す', async () => {
    await runWith(0);
    expect(put).toHaveBeenCalledWith(
      expect.objectContaining({ guild_id: 'guild', channel_id: 'channel', user_id: 'user', message: ['code'] })
    );
  });
});
