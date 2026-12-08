import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import {
  type Credentials,
  loadPendingRegistration,
  openDb,
  type PendingRegistration,
  saveCredentials,
  savePendingRegistration,
} from './db';

const DEVICE_TYPE = 'A2CZJZGLK2JJVM';
const MARKETPLACE = 'ATVPDKIKX0DER';
const DEVICE_NAME = 'reading-api homelab';

export function newPendingRegistration(): PendingRegistration {
  const serial = randomBytes(16).toString('hex').toUpperCase();
  return {
    serial,
    verifier: randomBytes(32).toString('base64url'),
    clientId: Buffer.from(`${serial}#${DEVICE_TYPE}`).toString('hex'),
  };
}

export function signInUrl(pending: PendingRegistration): string {
  const challenge = createHash('sha256')
    .update(pending.verifier)
    .digest('base64url');
  const params = new URLSearchParams({
    'openid.oa2.response_type': 'code',
    'openid.oa2.code_challenge_method': 'S256',
    'openid.oa2.code_challenge': challenge,
    'openid.return_to': 'https://www.amazon.com/ap/maplanding',
    'openid.assoc_handle': 'amzn_audible_ios_us',
    'openid.identity': 'http://specs.openid.net/auth/2.0/identifier_select',
    pageId: 'amzn_audible_ios',
    accountStatusPolicy: 'P1',
    'openid.claimed_id': 'http://specs.openid.net/auth/2.0/identifier_select',
    'openid.mode': 'checkid_setup',
    'openid.ns.oa2': 'http://www.amazon.com/ap/ext/oauth/2',
    'openid.oa2.client_id': `device:${pending.clientId}`,
    'openid.ns.pape': 'http://specs.openid.net/extensions/pape/1.0',
    marketPlaceId: MARKETPLACE,
    'openid.oa2.scope': 'device_auth_access',
    forceMobileLayout: 'true',
    'openid.ns': 'http://specs.openid.net/auth/2.0',
    'openid.pape.max_auth_age': '0',
  });
  return `https://www.amazon.com/ap/signin?${params}`;
}

export function authorizationCode(landingUrl: string): string {
  const code = new URL(landingUrl.trim()).searchParams.get(
    'openid.oa2.authorization_code',
  );
  if (!code) {
    throw new Error(
      'the landing URL has no openid.oa2.authorization_code; copy the whole address of the page Amazon lands on after sign-in',
    );
  }
  return code;
}

export async function registerDevice(
  pending: PendingRegistration,
  code: string,
  fetchFn: typeof fetch = fetch,
): Promise<Credentials> {
  const response = await fetchFn('https://api.amazon.com/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      requested_token_type: [
        'bearer',
        'mac_dms',
        'website_cookies',
        'store_authentication_cookie',
      ],
      cookies: { website_cookies: [], domain: '.amazon.com' },
      registration_data: {
        domain: 'Device',
        app_version: '3.56.2',
        device_serial: pending.serial,
        device_type: DEVICE_TYPE,
        device_name: DEVICE_NAME,
        os_version: '15.0.0',
        software_version: '35602678',
        device_model: 'iPhone',
        app_name: 'reading-api',
      },
      auth_data: {
        client_id: pending.clientId,
        authorization_code: code,
        code_verifier: pending.verifier,
        code_algorithm: 'SHA-256',
        client_domain: 'DeviceLegacy',
      },
      requested_extensions: ['device_info', 'customer_info'],
    }),
  });
  const body = (await response.json()) as {
    response?: {
      success?: {
        tokens?: {
          bearer?: { refresh_token?: string };
          mac_dms?: { adp_token?: string; device_private_key?: string };
        };
      };
      error?: unknown;
    };
  };
  const tokens = body.response?.success?.tokens;
  const refreshToken = tokens?.bearer?.refresh_token;
  const adpToken = tokens?.mac_dms?.adp_token;
  const devicePrivateKey = tokens?.mac_dms?.device_private_key;
  if (!response.ok || !refreshToken || !adpToken || !devicePrivateKey) {
    throw new Error(
      `register HTTP ${response.status}: ${JSON.stringify(body.response?.error ?? body).slice(0, 300)}`,
    );
  }
  return { serial: pending.serial, refreshToken, adpToken, devicePrivateKey };
}

async function cli(command: string | undefined, arg: string | undefined) {
  const db = openDb(join(process.env.DATA_DIR ?? '/data', 'reading.db'));
  if (command === 'start') {
    const pending = newPendingRegistration();
    savePendingRegistration(db, pending);
    console.log(
      'Open this, sign in, then run finish with the address you land on:\n',
    );
    console.log(signInUrl(pending));
    return;
  }
  if (command === 'finish' && arg) {
    const pending = loadPendingRegistration(db);
    if (!pending) throw new Error('no pending registration: run start first');
    saveCredentials(db, await registerDevice(pending, authorizationCode(arg)));
    console.log(`registered as ${DEVICE_NAME}`);
    return;
  }
  console.error("usage: bun src/register.ts start | finish '<landing url>'");
  process.exitCode = 2;
}

if (import.meta.main) {
  await cli(process.argv[2], process.argv[3]);
}
