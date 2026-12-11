import axios from 'axios';
import { CONFIG } from '../../../config/config.js';
import { Tool } from './types.js';

const BRAVE_SEARCH_URL = 'https://api.search.brave.com/res/v1/web/search';
const TIMEOUT_MS = 10_000;
const DEFAULT_COUNT = 5;
const MAX_COUNT = 10;
const FRESHNESS = ['pd', 'pw', 'pm', 'py'] as const;

type BraveWebResult = {
  title?: string;
  url?: string;
  description?: string;
  age?: string;
  profile?: { name?: string };
  extra_snippets?: string[];
};

type BraveSearchResponse = {
  web?: { results?: BraveWebResult[] };
};

/**
 * Brave Search API のキー
 * `config.ts` は gitignore されており、既存の環境には `BRAVE_SEARCH` が無いことがあるため任意項目として読む
 */
export function braveSearchKey(): string {
  return (CONFIG as { BRAVE_SEARCH?: { KEY?: string } }).BRAVE_SEARCH?.KEY?.trim() ?? '';
}

/** 検索結果の説明文に含まれる <strong> などのタグと実体参照を取り除く */
export function stripTags(text: string): string {
  return text
    .replace(/<[^>]*>/g, '')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .trim();
}

function clampCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_COUNT;
  return Math.min(MAX_COUNT, Math.max(1, Math.trunc(value)));
}

export const webSearchTool: Tool = {
  definition: {
    type: 'function',
    function: {
      name: 'web_search',
      description:
        'Web 検索を行い、検索結果のタイトル・URL・概要を返します。最新の情報や知らない事柄について調べる必要があるとき、ユーザーに調べてほしいと頼まれたときに使用してください。概要だけでは足りない場合は、結果の URL を fetch_url で開いて本文を確認してください。',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: '検索クエリ',
          },
          count: {
            type: 'integer',
            description: `取得する件数 (1〜${MAX_COUNT}、省略時 ${DEFAULT_COUNT})`,
            minimum: 1,
            maximum: MAX_COUNT,
          },
          freshness: {
            type: 'string',
            enum: [...FRESHNESS],
            description: '新しさで絞り込む場合に指定 (pd=24時間以内, pw=1週間以内, pm=1か月以内, py=1年以内)',
          },
        },
        required: ['query'],
      },
    },
  },
  handler: async (args) => {
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    if (!query) {
      return JSON.stringify({ error: 'query is required' });
    }
    const key = braveSearchKey();
    if (!key) {
      return JSON.stringify({ query, error: 'web search is not configured' });
    }
    const freshness = FRESHNESS.find((f) => f === args.freshness);

    try {
      const res = await axios.get<BraveSearchResponse>(BRAVE_SEARCH_URL, {
        params: { q: query, count: clampCount(args.count), country: 'JP', ...(freshness ? { freshness } : {}) },
        headers: { Accept: 'application/json', 'X-Subscription-Token': key },
        timeout: TIMEOUT_MS,
        validateStatus: () => true,
      });

      if (res.status === 429) {
        return JSON.stringify({ query, error: 'rate limited, try again later' });
      }
      if (res.status < 200 || res.status >= 300) {
        return JSON.stringify({ query, error: `search failed with status ${res.status}` });
      }

      const results = (res.data.web?.results ?? [])
        .filter((r) => r.url)
        .map((r) => ({
          title: stripTags(r.title ?? ''),
          url: r.url,
          description: stripTags(r.description ?? ''),
          ...(r.profile?.name ? { site_name: r.profile.name } : {}),
          ...(r.age ? { age: r.age } : {}),
          ...(r.extra_snippets?.length ? { extra_snippets: r.extra_snippets.map(stripTags) } : {}),
        }));

      return JSON.stringify({ query, results });
    } catch (e) {
      return JSON.stringify({ query, error: (e as Error).message });
    }
  },
};
