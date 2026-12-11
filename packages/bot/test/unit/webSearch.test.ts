import { beforeEach, describe, expect, it, vi } from 'vitest';

const { axiosGet, config } = vi.hoisted(() => ({
  axiosGet: vi.fn(),
  config: { BRAVE_SEARCH: { KEY: 'test-key' } as { KEY?: string } | undefined },
}));

vi.mock('axios', () => ({ default: { get: axiosGet } }));
vi.mock('../../src/config/config.js', () => ({
  get CONFIG() {
    return { BRAVE_SEARCH: config.BRAVE_SEARCH };
  },
}));

const { webSearchTool, braveSearchKey, stripTags } =
  await import('../../src/bot/dot_function/chat_tools/webSearch.js');

const ctx = {} as Parameters<typeof webSearchTool.handler>[1];

async function run(args: Record<string, unknown>) {
  const result = await webSearchTool.handler(args, ctx);
  if (typeof result !== 'string') throw new Error('expected a text result');
  return JSON.parse(result);
}

beforeEach(() => {
  axiosGet.mockReset();
  config.BRAVE_SEARCH = { KEY: 'test-key' };
});

describe('stripTags', () => {
  it('タグを除き、実体参照を戻す', () => {
    expect(stripTags('<strong>みかん</strong> &amp; &quot;りんご&quot; &#39;x&#39; &lt;y&gt;')).toBe(
      `みかん & "りんご" 'x' <y>`
    );
  });
});

describe('braveSearchKey', () => {
  it('BRAVE_SEARCH が無い config では空文字を返す', () => {
    config.BRAVE_SEARCH = undefined;
    expect(braveSearchKey()).toBe('');
  });

  it('前後の空白を取り除く', () => {
    config.BRAVE_SEARCH = { KEY: '  abc  ' };
    expect(braveSearchKey()).toBe('abc');
  });
});

describe('web_search', () => {
  it('検索結果を整形して返す', async () => {
    axiosGet.mockResolvedValue({
      status: 200,
      data: {
        web: {
          results: [
            {
              title: '<strong>みかん</strong>の育て方',
              url: 'https://example.com/a',
              description: '<strong>みかん</strong>は冬に収穫',
              age: '2026年12月1日',
              profile: { name: 'Example' },
              extra_snippets: ['<strong>追加</strong>'],
            },
            { title: 'URL なし' },
          ],
        },
      },
    });

    const result = await run({ query: ' みかん ' });

    expect(result).toEqual({
      query: 'みかん',
      results: [
        {
          title: 'みかんの育て方',
          url: 'https://example.com/a',
          description: 'みかんは冬に収穫',
          site_name: 'Example',
          age: '2026年12月1日',
          extra_snippets: ['追加'],
        },
      ],
    });
    const [url, options] = axiosGet.mock.calls[0];
    expect(url).toBe('https://api.search.brave.com/res/v1/web/search');
    expect(options.params).toEqual({ q: 'みかん', count: 5, country: 'JP' });
    expect(options.headers['X-Subscription-Token']).toBe('test-key');
  });

  it('件数は 1〜10 に収め、正しい freshness だけ渡す', async () => {
    axiosGet.mockResolvedValue({ status: 200, data: {} });

    await run({ query: 'a', count: 50, freshness: 'pw' });
    await run({ query: 'a', count: 0, freshness: 'yesterday' });

    expect(axiosGet.mock.calls[0][1].params).toEqual({ q: 'a', count: 10, country: 'JP', freshness: 'pw' });
    expect(axiosGet.mock.calls[1][1].params).toEqual({ q: 'a', count: 1, country: 'JP' });
  });

  it('結果が無ければ空の配列を返す', async () => {
    axiosGet.mockResolvedValue({ status: 200, data: {} });
    expect(await run({ query: 'a' })).toEqual({ query: 'a', results: [] });
  });

  it('クエリが空ならリクエストしない', async () => {
    expect(await run({ query: '  ' })).toEqual({ error: 'query is required' });
    expect(axiosGet).not.toHaveBeenCalled();
  });

  it('キーが無ければリクエストしない', async () => {
    config.BRAVE_SEARCH = { KEY: '' };
    expect((await run({ query: 'a' })).error).toBe('web search is not configured');
    expect(axiosGet).not.toHaveBeenCalled();
  });

  it('レート制限・その他のエラーを返す', async () => {
    axiosGet.mockResolvedValueOnce({ status: 429, data: {} });
    axiosGet.mockResolvedValueOnce({ status: 401, data: {} });
    axiosGet.mockRejectedValueOnce(new Error('timeout of 10000ms exceeded'));

    expect((await run({ query: 'a' })).error).toBe('rate limited, try again later');
    expect((await run({ query: 'a' })).error).toBe('search failed with status 401');
    expect((await run({ query: 'a' })).error).toBe('timeout of 10000ms exceeded');
  });
});
