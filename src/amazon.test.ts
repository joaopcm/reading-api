import { describe, expect, it } from 'bun:test';
import { generateKeyPairSync, verify } from 'node:crypto';
import { AmazonAuthError, adpHeaders, createAmazon } from './amazon';
import type { Credentials } from './db';

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
});
const credentials: Credentials = {
  serial: 'SERIAL',
  refreshToken: 'Atnr|refresh',
  adpToken: '{enc:token}',
  devicePrivateKey: privateKey
    .export({ format: 'der', type: 'pkcs8' })
    .toString('base64'),
};

type Call = { url: URL; init: RequestInit };
type Route = (url: URL, init: RequestInit) => Response | undefined;

function stubFetch(route: Route) {
  const calls: Call[] = [];
  const fetchFn = (async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(input.toString());
    calls.push({ url, init });
    return route(url, init) ?? new Response('unexpected', { status: 599 });
  }) as typeof fetch;
  return { fetchFn, calls };
}

const cookieExchange = (url: URL) =>
  url.toString() === 'https://www.amazon.com/ap/exchangetoken/cookies'
    ? Response.json({
        response: {
          tokens: {
            cookies: {
              '.amazon.com.br': [
                { Name: 'session-id', Value: '"123"' },
                { Name: 'at-acbbr', Value: 'abc' },
              ],
            },
          },
        },
      })
    : undefined;

const csrfPage = (url: URL) =>
  url.pathname === '/hz/mycd/digital-console/contentlist/pdocs/dateDsc/'
    ? new Response(
        '<script>var other = { csrfToken: "nope" }; var csrfToken = "abc";</script>',
      )
    : undefined;

const item = (n: number) => ({
  asin: `ASIN${n}`,
  title: `Book ${n}`,
  acquiredTime: 1_796_750_847_873 + n,
  readStatus: n === 0 ? 'READ' : 'UNKNOWN',
});

describe('adpHeaders', () => {
  it('signs method, path, date, body and token', () => {
    const headers = adpHeaders(credentials, 'GET', '/p?q=1');
    expect(headers['x-adp-token']).toBe('{enc:token}');
    expect(headers['x-adp-alg']).toBe('SHA256withRSA:1.0');
    const signatureHeader = headers['x-adp-signature'] ?? '';
    const separator = signatureHeader.indexOf(':');
    const signature = signatureHeader.slice(0, separator);
    const date = signatureHeader.slice(separator + 1);
    expect(date).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}\+00:00Z$/);
    expect(
      verify(
        'RSA-SHA256',
        Buffer.from(`GET\n/p?q=1\n${date}\n\n{enc:token}`),
        publicKey,
        Buffer.from(signature, 'base64'),
      ),
    ).toBe(true);
  });
});

describe('createAmazon', () => {
  it('trades the refresh token for .amazon.com.br cookies', async () => {
    const { fetchFn, calls } = stubFetch(
      (url) =>
        cookieExchange(url) ??
        csrfPage(url) ??
        Response.json({ GetContentOwnershipData: { items: [] } }),
    );
    await createAmazon(credentials, fetchFn).listDocuments();

    const exchange = calls[0];
    expect(exchange?.init.method).toBe('POST');
    const form = new URLSearchParams(String(exchange?.init.body));
    expect(form.get('domain')).toBe('.amazon.com.br');
    expect(form.get('app_name')).toBe('Audible');
    expect(form.get('requested_token_type')).toBe('auth_cookies');
    expect(form.get('source_token_type')).toBe('refresh_token');
    expect(form.get('source_token')).toBe('Atnr|refresh');

    const headers = new Headers(calls[1]?.init.headers);
    expect(headers.get('cookie')).toBe('session-id=123; at-acbbr=abc');
  });

  it('pages through the whole list', async () => {
    const pages = [
      Array.from({ length: 25 }, (_, n) => item(n)),
      [25, 26, 27].map(item),
    ];
    const bodies: URLSearchParams[] = [];
    const { fetchFn } = stubFetch((url, init) => {
      const known = cookieExchange(url) ?? csrfPage(url);
      if (known) return known;
      if (url.pathname === '/hz/mycd/digital-console/ajax') {
        const body = new URLSearchParams(String(init.body));
        bodies.push(body);
        return Response.json({
          GetContentOwnershipData: { items: pages[bodies.length - 1] ?? [] },
        });
      }
    });

    const documents = await createAmazon(credentials, fetchFn).listDocuments();

    expect(documents).toHaveLength(28);
    expect(documents[0]).toEqual({
      asin: 'ASIN0',
      title: 'Book 0',
      acquiredAt: 1_796_750_847_873,
      readStatus: 'READ',
    });
    expect(bodies).toHaveLength(2);
    const second = JSON.parse(bodies[1]?.get('activityInput') ?? '{}');
    expect(second.fetchCriteria.startIndex).toBe(25);
    for (const body of bodies) {
      expect(body.get('clientId')).toBe('MYCD_WebService');
      expect(body.get('csrfToken')).toBe('abc');
      expect(body.get('activity')).toBe('GetContentOwnershipData');
    }
  });

  it('reads furthest page read', async () => {
    const { fetchFn, calls } = stubFetch((url) => {
      if (url.host !== 'cde-ta-g7g.amazon.com') return undefined;
      const records =
        url.searchParams.get('key') === 'WITH'
          ? [
              { type: 'kindle.mrpr', location: '1' },
              { type: 'kindle.lpr', location: '38513' },
            ]
          : [];
      return Response.json({ payload: { records } });
    });
    const amazon = createAmazon(credentials, fetchFn);
    expect(await amazon.readPosition('WITH')).toBe(38513);
    expect(await amazon.readPosition('WITHOUT')).toBeNull();
    expect(calls[0]?.url.pathname).toBe('/FionaCDEServiceEngine/sidecar');
    expect(calls[0]?.url.searchParams.get('type')).toBe('PDOC');
    expect(new Headers(calls[0]?.init.headers).get('x-adp-alg')).toBe(
      'SHA256withRSA:1.0',
    );
  });

  it('has no position for a document never opened', async () => {
    const { fetchFn } = stubFetch(
      () => new Response('<ResourceNotAvailableException/>', { status: 404 }),
    );
    expect(
      await createAmazon(credentials, fetchFn).readPosition('UNOPENED'),
    ).toBeNull();
  });

  it('throws AmazonAuthError on 401 or 403', async () => {
    for (const status of [401, 403]) {
      const exchange = stubFetch(() => new Response('no', { status }));
      await expect(
        createAmazon(credentials, exchange.fetchFn).listDocuments(),
      ).rejects.toBeInstanceOf(AmazonAuthError);

      const sidecar = stubFetch(() => new Response('no', { status }));
      await expect(
        createAmazon(credentials, sidecar.fetchFn).readPosition('A'),
      ).rejects.toBeInstanceOf(AmazonAuthError);
    }
  });

  it('treats any 4xx from the cookie exchange as a rejected login', async () => {
    const { fetchFn } = stubFetch(
      () => new Response('InvalidToken', { status: 400 }),
    );
    await expect(
      createAmazon(credentials, fetchFn).listDocuments(),
    ).rejects.toBeInstanceOf(AmazonAuthError);
  });

  it('throws Error with the status on a 500', async () => {
    const { fetchFn } = stubFetch(() => new Response('boom', { status: 500 }));
    const failure = createAmazon(credentials, fetchFn).readPosition('A');
    await expect(failure).rejects.toThrow('500');
    await expect(failure).rejects.not.toBeInstanceOf(AmazonAuthError);
  });
});

describe('createAmazon, paging and timeouts', () => {
  const listing = (pages: unknown[]) => {
    let page = 0;
    return stubFetch((url) => {
      const known = cookieExchange(url) ?? csrfPage(url);
      if (known) return known;
      if (url.pathname === '/hz/mycd/digital-console/ajax') {
        return Response.json(pages[Math.min(page++, pages.length - 1)]);
      }
    });
  };

  it('stops at numberOfItems', async () => {
    const full = Array.from({ length: 25 }, (_, n) => item(n));
    const { fetchFn, calls } = listing([
      { GetContentOwnershipData: { items: full, numberOfItems: 25 } },
    ]);
    expect(
      await createAmazon(credentials, fetchFn).listDocuments(),
    ).toHaveLength(25);
    expect(
      calls.filter((call) => call.url.pathname.endsWith('/ajax')),
    ).toHaveLength(1);
  });

  it('stops when amazon repeats a page', async () => {
    const full = Array.from({ length: 25 }, (_, n) => item(n));
    const { fetchFn } = listing([{ GetContentOwnershipData: { items: full } }]);
    expect(
      await createAmazon(credentials, fetchFn).listDocuments(),
    ).toHaveLength(25);
  });

  it('every amazon call has a timeout', async () => {
    const { fetchFn, calls } = listing([
      { GetContentOwnershipData: { items: [] } },
    ]);
    const amazon = createAmazon(credentials, fetchFn);
    await amazon.listDocuments();
    await amazon.readPosition('A').catch(() => {});
    expect(calls.length).toBeGreaterThan(2);
    for (const call of calls) {
      expect(call.init.signal).toBeInstanceOf(AbortSignal);
    }
  });
});
