import { describe, expect, it } from 'bun:test';
import { loadConfig } from './config';

const key = 'k'.repeat(32);
const full = {
  READ_KEY: key,
  ADMIN_KEY: key.replace(/k/g, 'a'),
  RESEND_API_KEY: 're_test',
  KINDLE_EMAIL: 'reader@kindle.com',
  REPLY_TO: 'me@example.com',
  ALERT_EMAIL: 'me@example.com',
};

describe('loadConfig', () => {
  it('names every missing variable', () => {
    let message = '';
    try {
      loadConfig({});
    } catch (error) {
      message = (error as Error).message;
    }
    for (const name of [
      'READ_KEY',
      'ADMIN_KEY',
      'RESEND_API_KEY',
      'KINDLE_EMAIL',
      'REPLY_TO',
      'ALERT_EMAIL',
    ]) {
      expect(message).toContain(name);
    }
  });

  it('refuses short keys', () => {
    expect(() => loadConfig({ ...full, READ_KEY: 'x' })).toThrow(
      'READ_KEY must be at least 32 characters, got 1',
    );
  });

  it('applies defaults', () => {
    const config = loadConfig(full);
    expect(config.port).toBe(3000);
    expect(config.dataDir).toBe('/data');
    expect(config.fromEmail).toBe('kindle@mail.jopcmelo.com');
  });
});
