import { beforeEach, describe, expect, it, vi } from 'vitest';

const { axiosGet, dnsLookup } = vi.hoisted(() => ({ axiosGet: vi.fn(), dnsLookup: vi.fn() }));

vi.mock('axios', () => ({ default: { get: axiosGet } }));
vi.mock('node:dns', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:dns')>();
  const mocked = { ...actual, promises: { ...actual.promises, lookup: dnsLookup } };
  return { ...mocked, default: mocked };
});

const { fetchUrlTool, extractHtml, decodeBody, sniffImageType } =
  await import('../../src/bot/dot_function/chat_tools/fetchUrl.js');

const ctx = {} as Parameters<typeof fetchUrlTool.handler>[1];

async function runRaw(url: unknown) {
  return fetchUrlTool.handler({ url }, ctx);
}

async function run(url: unknown) {
  const result = await runRaw(url);
  if (typeof result !== 'string') throw new Error('expected a text result');
  return JSON.parse(result);
}

function htmlResponse(html: string, status = 200, headers: Record<string, string> = {}) {
  return {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', ...headers },
    data: Buffer.from(html),
  };
}

beforeEach(() => {
  axiosGet.mockReset();
  dnsLookup.mockReset();
  dnsLookup.mockResolvedValue([{ address: '203.0.113.10', family: 4 }]);
});

describe('extractHtml', () => {
  it('タイトル・説明・本文を取り出し、スクリプトやナビゲーションは除く', () => {
    const result = extractHtml(
      `<html><head><title>ページ</title><meta property="og:site_name" content="サイト">
      <meta name="description" content="説明文"></head>
      <body><nav>メニュー</nav><article><h1>見出し</h1><p>本文1</p><p>本文2</p><script>alert(1)</script></article>
      <footer>フッター</footer></body></html>`,
      'https://example.com/'
    );
    expect(result.title).toBe('ページ');
    expect(result.description).toBe('説明文');
    expect(result.site_name).toBe('サイト');
    expect(result.content).toBe('見出し\n本文1\n本文2');
  });

  it('og:title を title より優先する', () => {
    const result = extractHtml(
      '<html><head><title>t</title><meta property="og:title" content="og"></head><body>x</body></html>',
      'https://example.com/'
    );
    expect(result.title).toBe('og');
  });
});

describe('decodeBody', () => {
  it('meta の charset で Shift_JIS をデコードする', async () => {
    const iconv = (await import('iconv-lite')).default;
    const body = Buffer.concat([
      Buffer.from('<html><head><meta charset="Shift_JIS"></head><body>'),
      iconv.encode('みかん', 'Shift_JIS'),
      Buffer.from('</body></html>'),
    ]);
    expect(decodeBody(body, 'text/html', true)).toContain('みかん');
  });
});

describe('fetch_url', () => {
  it('HTML ページの内容を返す', async () => {
    axiosGet.mockResolvedValue(htmlResponse('<title>T</title><body><p>hello</p></body>'));
    const result = await run('https://example.com/a');
    expect(result).toMatchObject({
      final_url: 'https://example.com/a',
      status: 200,
      title: 'T',
      content: 'hello',
      truncated: false,
    });
  });

  it('長い本文は切り詰める', async () => {
    axiosGet.mockResolvedValue(htmlResponse(`<body><p>${'あ'.repeat(10000)}</p></body>`));
    const result = await run('https://example.com/');
    expect(result.content).toHaveLength(8000);
    expect(result.truncated).toBe(true);
  });

  it('http/https 以外と不正な URL は拒否する', async () => {
    expect((await run('file:///etc/passwd')).error).toMatch(/unsupported protocol/);
    expect((await run('not a url')).error).toBe('invalid url');
    expect(axiosGet).not.toHaveBeenCalled();
  });

  it('公開されていないアドレスへの接続は拒否する', async () => {
    expect((await run('http://127.0.0.1/')).error).toMatch(/blocked/);
    expect((await run('http://[::1]/')).error).toMatch(/blocked/);
    dnsLookup.mockResolvedValue([{ address: '192.168.0.1', family: 4 }]);
    expect((await run('http://intranet.example/')).error).toMatch(/blocked/);
    expect(axiosGet).not.toHaveBeenCalled();
  });

  it('リダイレクト先が公開されていないアドレスなら拒否する', async () => {
    axiosGet.mockResolvedValueOnce({
      status: 302,
      headers: { location: 'http://169.254.169.254/latest' },
      data: Buffer.alloc(0),
    });
    const result = await run('https://example.com/');
    expect(result.error).toMatch(/blocked/);
    expect(axiosGet).toHaveBeenCalledTimes(1);
  });

  it('拒否したアドレスの IP をメッセージに含めない', async () => {
    dnsLookup.mockResolvedValueOnce([{ address: '192.168.0.1', family: 4 }]);
    expect((await run('http://intranet.example/')).error).toBe('blocked address: intranet.example');

    // リダイレクト先が IP アドレスの場合
    axiosGet.mockResolvedValueOnce({
      status: 302,
      headers: { location: 'http://192.168.0.1/' },
      data: Buffer.alloc(0),
    });
    expect(await run('https://example.com/')).toEqual({ url: 'https://example.com/', error: 'blocked address' });

    // 事前チェックを通ったあと、接続するときの名前解決で拒否した場合
    const { lookup } = axiosGet.mock.calls[0][1].httpAgent.options;
    const error = await new Promise<Error>((resolve) => lookup('localhost', {}, resolve));
    expect(error.message).toBe('blocked address: localhost');
  });

  it('リダイレクトを追って最終的な URL を返す', async () => {
    axiosGet
      .mockResolvedValueOnce({ status: 301, headers: { location: '/b' }, data: Buffer.alloc(0) })
      .mockResolvedValueOnce(htmlResponse('<body>ok</body>'));
    const result = await run('https://example.com/a');
    expect(result.final_url).toBe('https://example.com/b');
    expect(result.content).toBe('ok');
  });

  it('テキストでも画像でもない内容は種類とサイズだけ返す', async () => {
    axiosGet.mockResolvedValue({ status: 200, headers: { 'content-type': 'application/pdf' }, data: Buffer.alloc(10) });
    const result = await run('https://example.com/a.pdf');
    expect(result).toMatchObject({ content_type: 'application/pdf', size: 10 });
    expect(result.content).toBeUndefined();
  });

  it('対応していない画像形式はその旨を返す', async () => {
    axiosGet.mockResolvedValue({
      status: 200,
      headers: { 'content-type': 'image/svg+xml' },
      data: Buffer.from('<svg/>'),
    });
    // image/svg+xml は +xml なのでテキストとして扱う
    expect((await run('https://example.com/a.svg')).content).toBe('<svg/>');

    axiosGet.mockResolvedValue({ status: 200, headers: { 'content-type': 'image/avif' }, data: Buffer.alloc(10) });
    expect((await run('https://example.com/a.avif')).note).toMatch(/対応していない画像形式/);
  });

  it('画像は data URL にして images で返す', async () => {
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)]);
    axiosGet.mockResolvedValue({ status: 200, headers: { 'content-type': 'image/png' }, data: png });
    const result = await runRaw('https://example.com/a.png');
    if (typeof result === 'string') throw new Error('expected an image result');
    expect(JSON.parse(result.content)).toMatchObject({ image_type: 'image/png', size: png.length });
    expect(result.images).toEqual([
      { type: 'image_url', image_url: { url: `data:image/png;base64,${png.toString('base64')}` } },
    ]);
  });

  it('Content-Type が画像でなくても中身が画像なら画像として扱う', async () => {
    const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 '), Buffer.alloc(8)]);
    axiosGet.mockResolvedValue({ status: 200, headers: { 'content-type': 'application/octet-stream' }, data: webp });
    const result = await runRaw('https://example.com/image');
    if (typeof result === 'string') throw new Error('expected an image result');
    expect(result.images[0].image_url.url).toMatch(/^data:image\/webp;base64,/);
  });
});

describe('sniffImageType', () => {
  it('先頭のバイト列で画像形式を判定する', () => {
    expect(sniffImageType(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg');
    expect(sniffImageType(Buffer.from('GIF89a......'))).toBe('image/gif');
    expect(sniffImageType(Buffer.from('RIFF\0\0\0\0WAVE'))).toBeUndefined();
    expect(sniffImageType(Buffer.from('<html>'))).toBeUndefined();
  });
});
