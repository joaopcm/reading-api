import { createPrivateKey, createSign, type KeyObject } from 'node:crypto';
import type { Credentials } from './db';

const SITE = 'https://www.amazon.com.br';
const COOKIE_DOMAIN = '.amazon.com.br';
const SYNC_HOST = 'https://cde-ta-g7g.amazon.com';
const LIST_PAGE = '/hz/mycd/digital-console/contentlist/pdocs/dateDsc/';
const PAGE_SIZE = 25;
const REQUEST_TIMEOUT_MS = 60_000;
const BROWSER_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
const DEVICE_USER_AGENT = 'reading-api/1.0';

export class AmazonAuthError extends Error {}

export type AmazonDocument = {
  asin: string;
  title: string;
  acquiredAt: number;
  readStatus: string;
};

const keys = new Map<string, KeyObject>();

function privateKey(text: string): KeyObject {
  let key = keys.get(text);
  if (!key) {
    key = createPrivateKey(
      text.includes('BEGIN')
        ? text
        : { key: Buffer.from(text, 'base64'), format: 'der', type: 'pkcs8' },
    );
    keys.set(text, key);
  }
  return key;
}

export function adpHeaders(
  creds: Credentials,
  method: string,
  path: string,
  body = '',
  now = new Date(),
): Record<string, string> {
  const date = `${now.toISOString().replace('Z', '')}000+00:00Z`;
  const signature = createSign('RSA-SHA256')
    .update(`${method}\n${path}\n${date}\n${body}\n${creds.adpToken}`)
    .sign(privateKey(creds.devicePrivateKey), 'base64');
  return {
    'x-adp-token': creds.adpToken,
    'x-adp-alg': 'SHA256withRSA:1.0',
    'x-adp-signature': `${signature}:${date}`,
    'User-Agent': DEVICE_USER_AGENT,
  };
}

async function check(
  response: Response,
  what: string,
  rejectsLogin = (status: number): boolean => status === 401 || status === 403,
): Promise<Response> {
  if (response.ok) return response;
  const detail = (await response.text()).slice(0, 300);
  const message = `${what}: HTTP ${response.status} ${detail}`;
  if (rejectsLogin(response.status)) {
    throw new AmazonAuthError(message);
  }
  throw new Error(message);
}

type CookieToken = { Name: string; Value: string };

export function createAmazon(
  creds: Credentials,
  fetchFn: typeof fetch = fetch,
) {
  let cookies: Map<string, string> | null = null;

  async function exchangeCookies(): Promise<Map<string, string>> {
    const response = await fetchFn(
      'https://www.amazon.com/ap/exchangetoken/cookies',
      {
        method: 'POST',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': BROWSER_USER_AGENT,
        },
        body: new URLSearchParams({
          app_name: 'Audible',
          requested_token_type: 'auth_cookies',
          domain: COOKIE_DOMAIN,
          source_token_type: 'refresh_token',
          source_token: creds.refreshToken,
        }).toString(),
      },
    );
    await check(
      response,
      'cookie exchange',
      (status) => status >= 400 && status < 500,
    );
    const body = (await response.json()) as {
      response?: { tokens?: { cookies?: Record<string, CookieToken[]> } };
    };
    const tokens = body.response?.tokens?.cookies?.[COOKIE_DOMAIN];
    if (!tokens?.length) {
      throw new AmazonAuthError(
        `cookie exchange returned no ${COOKIE_DOMAIN} cookies`,
      );
    }
    return new Map(
      tokens.map((token) => [token.Name, token.Value.replace(/^"|"$/g, '')]),
    );
  }

  async function site(path: string, init: RequestInit = {}) {
    cookies ??= await exchangeCookies();
    const jar = cookies;
    const response = await fetchFn(`${SITE}${path}`, {
      ...init,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: {
        ...(init.headers as Record<string, string>),
        Cookie: [...jar].map(([name, value]) => `${name}=${value}`).join('; '),
        'User-Agent': BROWSER_USER_AGENT,
      },
    });
    for (const setCookie of response.headers.getSetCookie()) {
      const [pair = ''] = setCookie.split(';');
      const separator = pair.indexOf('=');
      if (separator > 0) {
        jar.set(pair.slice(0, separator), pair.slice(separator + 1));
      }
    }
    return check(response, `${init.method ?? 'GET'} ${path}`);
  }

  async function listDocuments(): Promise<AmazonDocument[]> {
    const page = await (await site(LIST_PAGE)).text();
    const csrfToken = page.match(/var csrfToken = "([^"]+)"/)?.[1];
    if (!csrfToken) {
      throw new AmazonAuthError(
        'the content list page has no csrfToken; the cookies were likely rejected',
      );
    }

    const documents: AmazonDocument[] = [];
    const seen = new Set<string>();
    for (let startIndex = 0; ; startIndex += PAGE_SIZE) {
      const activityInput = {
        contentType: 'KindlePDoc',
        contentCategoryReference: 'pdocs',
        itemStatusList: ['Active'],
        fetchCriteria: {
          sortOrder: 'DESCENDING',
          sortIndex: 'DATE',
          startIndex,
          batchSize: PAGE_SIZE,
          totalContentCount: -1,
        },
        surfaceType: 'LargeDesktop',
      };
      const response = await site('/hz/mycd/digital-console/ajax', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Referer: `${SITE}${LIST_PAGE}`,
        },
        body: new URLSearchParams({
          activity: 'GetContentOwnershipData',
          activityInput: JSON.stringify(activityInput),
          csrfToken,
          clientId: 'MYCD_WebService',
        }).toString(),
      });
      const body = (await response.json()) as {
        GetContentOwnershipData?: {
          items?: {
            asin: string;
            title: string;
            acquiredTime: number;
            readStatus: string;
          }[];
          numberOfItems?: number;
        };
      };
      const items = body.GetContentOwnershipData?.items;
      if (!items) {
        throw new Error(
          `content list has no items: ${JSON.stringify(body).slice(0, 300)}`,
        );
      }
      const fresh = items.filter((item) => !seen.has(item.asin));
      for (const item of fresh) {
        seen.add(item.asin);
        documents.push({
          asin: item.asin,
          title: item.title,
          acquiredAt: item.acquiredTime,
          readStatus: item.readStatus,
        });
      }
      const total = body.GetContentOwnershipData?.numberOfItems;
      if (
        items.length < PAGE_SIZE ||
        fresh.length === 0 ||
        (total !== undefined && documents.length >= total)
      ) {
        return documents;
      }
    }
  }

  async function readPosition(asin: string): Promise<number | null> {
    const path = `/FionaCDEServiceEngine/sidecar?type=PDOC&key=${encodeURIComponent(asin)}`;
    const response = await fetchFn(`${SYNC_HOST}${path}`, {
      headers: adpHeaders(creds, 'GET', path),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (response.status === 404) return null;
    await check(response, `sidecar ${asin}`);
    const body = (await response.json()) as {
      payload?: { records?: { type: string; location?: string }[] };
    };
    const record = body.payload?.records?.find(
      (entry) => entry.type === 'kindle.lpr',
    );
    return record?.location ? Number(record.location) : null;
  }

  return { listDocuments, readPosition };
}
