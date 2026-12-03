import { spawn } from 'node:child_process';
import type { Readable } from 'node:stream';

// yt-dlp の実行ファイル (PATH 上にない場合は YTDLP_PATH で指定する)
const YTDLP_PATH = process.env.YTDLP_PATH || 'yt-dlp';

// YouTube の JS チャレンジを解くランタイム (例: node)。yt-dlp-ejs が必要 (pip install "yt-dlp[default]")。
// 有効にすると yt-dlp が TV クライアントを使い、サイトの要求で毎回 5 秒待つため、曲の開始が遅くなる。
// 既定では無効にしておき、JS ランタイムなしで取得できなくなったときに YTDLP_JS_RUNTIME=node を設定する。
const JS_RUNTIME_ARGS = process.env.YTDLP_JS_RUNTIME ? ['--js-runtimes', process.env.YTDLP_JS_RUNTIME] : [];

/**
 * yt-dlp で動画の音声を取得し、標準出力をストリームとして返す。
 *
 * YouTube は PO Token のないリクエストに対して音声の先頭 1MB 程度しか返さないことがあり、
 * youtubei.js の download では途中で 403 になる。yt-dlp はこの対策に追従しているため、
 * 音声の取得だけ yt-dlp に任せる (メタデータの取得は youtubei.js のまま)。
 *
 * 最初のデータが届くまで待ってから返すので、取得に失敗した場合は yt-dlp のエラー内容で reject する。
 * YouTube はまれに一時的な 403 を返すため、データが届く前に失敗したときは一定回数まで再試行する。
 * @param videoId 動画ID
 * @returns 音声データのストリーム
 */
export async function streamAudio(videoId: string, attempts = 2): Promise<Readable> {
  for (let i = 1; ; i++) {
    try {
      return await spawnYtdlp(videoId);
    } catch (e) {
      // 実行ファイルが無いなど、再試行しても変わらないエラーはそのまま投げる
      if (i >= attempts || (e as NodeJS.ErrnoException).code === 'ENOENT') {
        throw e;
      }
    }
  }
}

async function spawnYtdlp(videoId: string): Promise<Readable> {
  const proc = spawn(
    YTDLP_PATH,
    [
      '-q',
      '--no-warnings',
      '--no-playlist',
      ...JS_RUNTIME_ARGS,
      '-f',
      'bestaudio',
      '-o',
      '-',
      `https://www.youtube.com/watch?v=${videoId}`,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );

  let stderr = '';
  proc.stderr.on('data', (d: Buffer) => {
    stderr = (stderr + d.toString()).slice(-2000);
  });
  const failure = (code: number | null) => new Error(`yt-dlp が失敗した (code: ${code}): ${stderr.trim()}`);

  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      proc.stdout.off('readable', onReadable);
      proc.off('error', onError);
      proc.off('exit', onExit);
    };
    const onReadable = () => {
      // 何も出力せずに終了したときも readable が発火するので、データが届くまでは待つ
      if (proc.stdout.readableLength === 0) {
        return;
      }
      cleanup();
      resolve();
    };
    const onError = (e: Error) => {
      cleanup();
      reject(e);
    };
    const onExit = (code: number | null) => {
      cleanup();
      if (code === 0) {
        resolve();
      } else {
        reject(failure(code));
      }
    };
    proc.stdout.on('readable', onReadable);
    proc.once('error', onError);
    proc.once('exit', onExit);
  });

  // 再生途中で失敗したときはストリームをエラーで閉じる
  proc.once('exit', (code) => {
    if (code !== 0) {
      proc.stdout.destroy(failure(code));
    }
  });
  // スキップや停止でストリームが閉じられたら yt-dlp も止める
  proc.stdout.once('close', () => {
    if (proc.exitCode === null) {
      proc.kill();
    }
  });

  return proc.stdout;
}
