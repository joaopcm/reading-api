import { describe, expect, it } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  authorizationCode,
  newPendingRegistration,
  signInUrl,
} from './register';

describe('registration', () => {
  it('client id is hex of serial#device type', () => {
    const pending = newPendingRegistration();
    expect(Buffer.from(pending.clientId, 'hex').toString()).toBe(
      `${pending.serial}#A2CZJZGLK2JJVM`,
    );
  });

  it('url carries the PKCE challenge of the verifier', () => {
    const pending = newPendingRegistration();
    const url = new URL(signInUrl(pending));
    expect(url.origin + url.pathname).toBe('https://www.amazon.com/ap/signin');
    expect(url.searchParams.get('openid.oa2.code_challenge')).toBe(
      createHash('sha256').update(pending.verifier).digest('base64url'),
    );
    expect(url.searchParams.get('openid.oa2.code_challenge_method')).toBe(
      'S256',
    );
    expect(url.searchParams.get('openid.oa2.scope')).toBe('device_auth_access');
    expect(url.searchParams.get('openid.oa2.client_id')).toBe(
      `device:${pending.clientId}`,
    );
  });

  it('reads the code from the landing url', () => {
    expect(
      authorizationCode(
        'https://www.amazon.com/ap/maplanding?openid.oa2.authorization_code=ANcode123&openid.mode=id_res',
      ),
    ).toBe('ANcode123');
  });

  it('explains a landing url without a code', () => {
    expect(() =>
      authorizationCode('https://www.amazon.com/ap/maplanding?x=1'),
    ).toThrow('openid.oa2.authorization_code');
  });
});
