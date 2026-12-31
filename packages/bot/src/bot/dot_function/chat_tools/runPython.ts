import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { LogLevel } from '@orangebot/shared';
import { Logger } from '../../../common/logger.js';
import { Tool, ToolContext } from './types.js';

// containers/python/build.sh でビルドするイメージ
const IMAGE = 'localhost/orangebot-python:latest';
const TIMEOUT_SEC = 10;
const MEMORY_MB = 256;
const MAX_CONCURRENCY = 4;
// コンテナの起動や後片付けで podman が固まったときに、待つのをやめるまでの猶予
const PODMAN_GRACE_SEC = 10;
// 出力がこれを超えたらコンテナを止める (print し続けるコードの出力を bot が受け取り続けないため)
const MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_STDOUT_CHARS = 8000;
const MAX_STDERR_CHARS = 2000;
const EMPTY_OUTPUT_NOTE = '出力が空です。print()を使ってください';

// podman run の --timeout で止められたときの終了コード
const EXIT_TIMEOUT = 255;
// SIGKILL で止められたときの終了コード (メモリの上限を超えるとカーネルに止められる)
const EXIT_KILLED = 137;
// podman がコンテナを起動できなかったときの終了コード
const EXIT_PODMAN_ERROR = 125;

type SandboxResult = {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  /** 出力が多すぎて途中で止めた */
  overflowed: boolean;
  elapsedMs: number;
};

let running = 0;

/** イメージがビルド済みで、run_python を使えるか */
export function pythonSandboxAvailable(): boolean {
  return spawnSync('podman', ['image', 'exists', IMAGE], { stdio: 'ignore', timeout: 10_000 }).status === 0;
}

/**
 * コンテナの起動引数
 * 実行するコードは Discord のユーザーや Web ページの内容に左右されるため、悪意があるものとして扱う。
 * ホストのディレクトリや環境変数 (トークンなど) は渡さないこと
 */
function podmanArgs(name: string): string[] {
  return [
    '--log-level=error',
    'run',
    '--rm',
    '--interactive',
    '--pull=never',
    `--name=${name}`,
    // 出力を journald に残さない
    '--log-driver=none',
    // bot が落ちても、コンテナは podman 側で止まる
    `--timeout=${TIMEOUT_SEC}`,
    '--network=none',
    '--no-hosts',
    // 既定ではホストの HTTP_PROXY などがコンテナに渡る
    '--http-proxy=false',
    '--read-only',
    '--read-only-tmpfs=false',
    '--tmpfs=/tmp:rw,size=64m,mode=1777,noexec,nosuid,nodev',
    '--cap-drop=all',
    '--security-opt=no-new-privileges',
    '--user=65534:65534',
    `--memory=${MEMORY_MB}m`,
    // memory と同じ値にしてスワップを使わせない
    `--memory-swap=${MEMORY_MB}m`,
    '--cpus=1',
    '--pids-limit=64',
    '--ulimit=core=0',
    IMAGE,
    // -u: 時間切れで止められても、それまでの出力が残るようにする
    ...['python3', '-I', '-B', '-u', '-X', 'utf8', '-'],
  ];
}

/** 使い捨てのコンテナでコードを実行する。podman を起動できなければ reject する */
function runInSandbox(code: string): Promise<SandboxResult> {
  return new Promise((resolve, reject) => {
    const name = `orangebot-python-${randomUUID()}`;
    const startedAt = Date.now();
    const proc = spawn('podman', podmanArgs(name), { stdio: ['pipe', 'pipe', 'pipe'] });

    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let bytes = 0;
    let overflowed = false;
    const collect = (chunks: Buffer[]) => (chunk: Buffer) => {
      if (overflowed) return;
      chunks.push(chunk);
      bytes += chunk.length;
      if (bytes > MAX_OUTPUT_BYTES) {
        overflowed = true;
        // 失敗しても --timeout で止まるので、エラーは無視する
        spawn('podman', ['kill', name], { stdio: 'ignore' }).on('error', () => undefined);
      }
    };
    proc.stdout.on('data', collect(stdout));
    proc.stderr.on('data', collect(stderr));

    const watchdog = setTimeout(() => proc.kill('SIGKILL'), (TIMEOUT_SEC + PODMAN_GRACE_SEC) * 1000);

    proc.once('error', (e) => {
      clearTimeout(watchdog);
      reject(e);
    });
    proc.once('close', (exitCode) => {
      clearTimeout(watchdog);
      resolve({
        exitCode,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
        overflowed,
        elapsedMs: Date.now() - startedAt,
      });
    });

    // コードを読み終える前に終了すると EPIPE になる。結果は close で受け取るので無視する
    proc.stdin.on('error', () => undefined);
    proc.stdin.end(code);
  });
}

/** 途中で止められた場合に、その理由を返す */
function abortReason(result: SandboxResult): string | undefined {
  if (result.overflowed) {
    return 'killed: too much output';
  }
  // sys.exit(255) と区別するため、経過時間も見る
  if (result.exitCode === null || (result.exitCode === EXIT_TIMEOUT && result.elapsedMs >= TIMEOUT_SEC * 1000)) {
    return `killed: timed out after ${TIMEOUT_SEC} seconds`;
  }
  if (result.exitCode === EXIT_KILLED) {
    return `killed: probably exceeded the memory limit (${MEMORY_MB}MB)`;
  }
  return undefined;
}

function log(ctx: ToolContext, level: LogLevel, message: string[]): void {
  Logger.put({
    guild_id: ctx.guildId,
    channel_id: ctx.message.channel.id,
    user_id: ctx.authorId,
    level,
    event: 'run_python',
    message,
  });
}

export const runPythonTool: Tool = {
  definition: {
    type: 'function',
    function: {
      name: 'run_python',
      description: `Python 3 のコードを実行し、標準出力と標準エラー出力を返します。桁の多い計算・統計・日付の計算・単位の換算・数式の処理・シミュレーションなど、正確な計算が必要なときに使用してください。結果は必ず print() で出力すること。最後の式は自動表示されない。標準ライブラリのほかに numpy と sympy が使えます。ネットワークには接続できず、変数やファイルは次の実行に引き継がれません。実行時間は ${TIMEOUT_SEC} 秒、メモリは ${MEMORY_MB}MB までです。`,
      parameters: {
        type: 'object',
        properties: {
          code: {
            type: 'string',
            description: '実行する Python のコード',
          },
        },
        required: ['code'],
      },
    },
  },
  handler: async (args, ctx) => {
    const code = typeof args.code === 'string' ? args.code : '';
    if (!code.trim()) {
      return JSON.stringify({ error: 'code is required' });
    }
    if (running >= MAX_CONCURRENCY) {
      return JSON.stringify({ error: 'too many executions in progress, try again later' });
    }

    running++;
    try {
      log(ctx, LogLevel.INFO, [code]);
      const result = await runInSandbox(code);

      if (result.exitCode === EXIT_PODMAN_ERROR) {
        // podman のエラーにはホスト側のパスなどが含まれるので、LLM には渡さずログにだけ残す
        log(ctx, LogLevel.ERROR, [result.stderr.slice(-MAX_STDERR_CHARS)]);
        return JSON.stringify({ error: 'failed to start the sandbox' });
      }

      const error = abortReason(result);
      return JSON.stringify({
        exit_code: result.exitCode,
        ...(error ? { error } : {}),
        stdout: result.stdout.slice(0, MAX_STDOUT_CHARS),
        ...(result.stdout.length > MAX_STDOUT_CHARS ? { stdout_truncated: true } : {}),
        // 説明文に書いても print() を忘れることがあるので、やり直せるように伝える
        ...(result.exitCode === 0 && !error && !result.stdout ? { note: EMPTY_OUTPUT_NOTE } : {}),
        // 例外の内容は末尾に出るので、長いときは末尾を残す
        ...(result.stderr ? { stderr: result.stderr.slice(-MAX_STDERR_CHARS) } : {}),
      });
    } catch (e) {
      log(ctx, LogLevel.ERROR, [(e as Error).message]);
      return JSON.stringify({ error: 'failed to start the sandbox' });
    } finally {
      running--;
    }
  },
};
