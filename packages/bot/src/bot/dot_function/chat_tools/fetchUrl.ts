import axios from 'axios';
import dns, { LookupAddress } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import iconv from 'iconv-lite';
import { JSDOM } from 'jsdom';
import { isNonPublicAddress } from '@orangebot/shared';
import { PictureService } from '../../../service/picture.service.js';
import { Tool } from './types.js';

const TIMEOUT_MS = 10_000;
const MAX_CONTENT_BYTES = 10 * 1024 * 1024;
// これより大きい画像は縮小してから LLM に渡す (添付ファイルと同じ基準)
const IMAGE_COMPRESS_THRESHOLD_MB = 1;
const MAX_REDIRECTS = 5;
const MAX_CONTENT_CHARS = 8000;
// ユーザーに頼まれてページを取りに行く bot であることを名乗る (ブラウザのふりはしない)
const USER_AGENT = 'OrangeBot/1.0 (+https://github.com/Rim-Earthlights/ts-orangebot)';

// 本文として扱わない要素
const NOISE_SELECTOR = 'script, style, noscript, template, nav, header, footer, aside, iframe, svg, form, button';

/**
 * 名前解決の結果に公開されていないアドレスが含まれていれば接続を拒否する lookup
 * 事前チェックの後に DNS の応答が変わる (DNS rebinding) 場合でも、実際の接続先をここで確かめる
 */
function safeLookup(
  hostname: string,
  options: dns.LookupOptions,
  callback: (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void
): void {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) {
      callback(err, '');
      return;
    }
    const blocked = addresses.find((a) => isNonPublicAddress(a.address));
    if (blocked) {
      callback(new Error(`blocked address: ${blocked.address}`), '');
      return;
    }
    if (options.all) {
      callback(null, addresses);
    } else {
      callback(null, addresses[0].address, addresses[0].family);
    }
  });
}

const httpAgent = new http.Agent({ lookup: safeLookup });
const httpsAgent = new https.Agent({ lookup: safeLookup });

/**
 * URL の接続先が公開されたアドレスかを確かめる。問題があればエラーメッセージを返す
 */
async function checkUrl(url: URL): Promise<string | undefined> {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return `unsupported protocol: ${url.protocol}`;
  }
  if (url.username || url.password) {
    return 'URLs with credentials are not allowed';
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host)) {
    return isNonPublicAddress(host) ? `blocked address: ${host}` : undefined;
  }
  let addresses: LookupAddress[];
  try {
    addresses = await dns.promises.lookup(host, { all: true });
  } catch {
    return `failed to resolve host: ${host}`;
  }
  const blocked = addresses.find((a) => isNonPublicAddress(a.address));
  return blocked ? `blocked address: ${host} (${blocked.address})` : undefined;
}

function headerValue(value: unknown): string | undefined {
  if (Array.isArray(value)) return value.length > 0 ? String(value[0]) : undefined;
  return value === undefined || value === null ? undefined : String(value);
}

function charsetFromContentType(contentType: string | undefined): string | undefined {
  return contentType?.match(/charset\s*=\s*["']?([\w.:-]+)/i)?.[1];
}

/**
 * LLM に渡せる画像形式 (PNG / JPEG / GIF / WebP) ならその MIME タイプを返す
 * Content-Type は当てにならないことがあるため、先頭のバイト列で判定する
 */
export function sniffImageType(body: Buffer): string | undefined {
  if (body.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (body[0] === 0xff && body[1] === 0xd8 && body[2] === 0xff) return 'image/jpeg';
  const head = body.subarray(0, 6).toString('latin1');
  if (head === 'GIF87a' || head === 'GIF89a') return 'image/gif';
  if (body.subarray(0, 4).toString('latin1') === 'RIFF' && body.subarray(8, 12).toString('latin1') === 'WEBP') {
    return 'image/webp';
  }
  return undefined;
}

/**
 * レスポンスのバイト列を文字列にする。charset はヘッダ、無ければ HTML の meta から決める
 */
export function decodeBody(body: Buffer, contentType: string | undefined, isHtml: boolean): string {
  let charset = charsetFromContentType(contentType);
  if (!charset && isHtml) {
    const head = body.subarray(0, 4096).toString('latin1');
    charset =
      head.match(/<meta[^>]+charset\s*=\s*["']?([\w.:-]+)/i)?.[1] ??
      charsetFromContentType(head.match(/<meta[^>]+http-equiv\s*=\s*["']?content-type["']?[^>]*>/i)?.[0]);
  }
  if (!charset || !iconv.encodingExists(charset)) {
    charset = 'utf-8';
  }
  return iconv.decode(body, charset);
}

function normalizeText(text: string): string {
  return text
    .replace(/[ \t\u00a0\u3000]+/g, ' ')
    .replace(/ *\n[\s]*/g, '\n')
    .trim();
}

function truncate(text: string): { content: string; truncated: boolean } {
  if (text.length <= MAX_CONTENT_CHARS) {
    return { content: text, truncated: false };
  }
  return { content: text.slice(0, MAX_CONTENT_CHARS), truncated: true };
}

export type HtmlSummary = {
  title?: string;
  description?: string;
  site_name?: string;
  content: string;
};

/**
 * HTML からタイトル・説明・本文を取り出す (スクリプトは実行しない)
 */
export function extractHtml(html: string, url: string): HtmlSummary {
  const { document } = new JSDOM(html, { url }).window;
  const meta = (selector: string): string | undefined =>
    document.querySelector(selector)?.getAttribute('content')?.trim() || undefined;

  const title = meta('meta[property="og:title"]') ?? (document.title.trim() || undefined);
  const description = meta('meta[property="og:description"]') ?? meta('meta[name="description"]');
  const siteName = meta('meta[property="og:site_name"]');

  document.querySelectorAll(NOISE_SELECTOR).forEach((el) => el.remove());
  // 段落の区切りが消えないよう、ブロック要素の後ろに改行を入れる
  document
    .querySelectorAll('p, div, br, li, h1, h2, h3, h4, h5, h6, tr, section, article, pre, blockquote')
    .forEach((el) => el.after(document.createTextNode('\n')));

  const root = document.querySelector('article') ?? document.querySelector('main') ?? document.body;
  const content = normalizeText(root?.textContent ?? '');

  return { title, description, site_name: siteName, content };
}

export const fetchUrlTool: Tool = {
  definition: {
    type: 'function',
    function: {
      name: 'fetch_url',
      description:
        '指定した URL の Web ページを取得し、タイトル・説明・本文テキストを返します。URL が画像 (PNG, JPEG, GIF, WebP) の場合は画像そのものを取得して見ることができます。ユーザーが URL を貼ったときや、ページや画像の内容を確認・要約する必要があるときに使用してください。',
      parameters: {
        type: 'object',
        properties: {
          url: {
            type: 'string',
            description: '取得する http または https の URL',
          },
        },
        required: ['url'],
      },
    },
  },
  handler: async (args) => {
    const raw = typeof args.url === 'string' ? args.url.trim() : '';
    let current: URL;
    try {
      current = new URL(raw);
    } catch {
      return JSON.stringify({ error: 'invalid url' });
    }

    try {
      for (let redirects = 0; ; redirects++) {
        const error = await checkUrl(current);
        if (error) {
          return JSON.stringify({ url: raw, error });
        }

        const res = await axios.get<ArrayBuffer>(current.toString(), {
          responseType: 'arraybuffer',
          timeout: TIMEOUT_MS,
          maxContentLength: MAX_CONTENT_BYTES,
          maxRedirects: 0,
          validateStatus: () => true,
          httpAgent,
          httpsAgent,
          proxy: false,
          headers: {
            'User-Agent': USER_AGENT,
            Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,image/*;q=0.9,*/*;q=0.8',
            'Accept-Language': 'ja,en;q=0.8',
          },
        });

        const location = headerValue(res.headers['location']);
        if (res.status >= 300 && res.status < 400 && location) {
          if (redirects >= MAX_REDIRECTS) {
            return JSON.stringify({ url: raw, error: 'too many redirects' });
          }
          current = new URL(location, current);
          continue;
        }

        const contentType = headerValue(res.headers['content-type']);
        const body = Buffer.from(res.data);
        const base = { url: raw, final_url: current.toString(), status: res.status, content_type: contentType };
        const mime = contentType?.split(';')[0].trim().toLowerCase() ?? '';
        const isHtml = mime === 'text/html' || mime === 'application/xhtml+xml';

        if (isHtml) {
          const summary = extractHtml(decodeBody(body, contentType, true), current.toString());
          return JSON.stringify({ ...base, ...summary, ...truncate(summary.content) });
        }
        if (
          mime.startsWith('text/') ||
          mime === 'application/json' ||
          mime.endsWith('+json') ||
          mime.endsWith('+xml')
        ) {
          return JSON.stringify({ ...base, ...truncate(normalizeText(decodeBody(body, contentType, false))) });
        }
        const imageType = sniffImageType(body);
        if (imageType) {
          // PictureService は WebP を縮小すると JPEG で出力するため、その場合は JPEG として扱う
          const outputType =
            imageType === 'image/webp' && body.length > IMAGE_COMPRESS_THRESHOLD_MB * 1024 * 1024
              ? 'image/jpeg'
              : imageType;
          const dataUrl = await new PictureService().compressImage(body, outputType, IMAGE_COMPRESS_THRESHOLD_MB);
          return {
            content: JSON.stringify({
              ...base,
              image_type: imageType,
              size: body.length,
              note: '画像を取得しました。画像は続くメッセージに添付されています。',
            }),
            images: [{ type: 'image_url', image_url: { url: dataUrl } }],
          };
        }
        return JSON.stringify({
          ...base,
          size: body.length,
          note: mime.startsWith('image/')
            ? '対応していない画像形式のため内容は取得できませんでした (対応形式: PNG, JPEG, GIF, WebP)。'
            : 'テキストではないため内容は取得できませんでした。',
        });
      }
    } catch (e) {
      return JSON.stringify({ url: raw, error: (e as Error).message });
    }
  },
};
