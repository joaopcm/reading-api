export type Config = {
  port: number;
  dataDir: string;
  readKey: string;
  adminKey: string;
  resendApiKey: string;
  kindleEmail: string;
  fromEmail: string;
  replyTo: string;
  alertEmail: string;
};

const MIN_KEY_LENGTH = 32;

export function loadConfig(env: Record<string, string | undefined>): Config {
  const problems: string[] = [];

  const required = (name: string) => {
    const value = env[name];
    if (!value) problems.push(`${name} is missing`);
    return value ?? '';
  };

  const key = (name: string) => {
    const value = required(name);
    if (value && value.length < MIN_KEY_LENGTH) {
      problems.push(
        `${name} must be at least ${MIN_KEY_LENGTH} characters, got ${value.length}`,
      );
    }
    return value;
  };

  const config: Config = {
    port: Number(env.PORT ?? 3000),
    dataDir: env.DATA_DIR ?? '/data',
    readKey: key('READ_KEY'),
    adminKey: key('ADMIN_KEY'),
    resendApiKey: required('RESEND_API_KEY'),
    kindleEmail: required('KINDLE_EMAIL'),
    fromEmail: env.FROM_EMAIL ?? 'kindle@mail.jopcmelo.com',
    replyTo: required('REPLY_TO'),
    alertEmail: required('ALERT_EMAIL'),
  };

  if (problems.length > 0) {
    throw new Error(`reading-api config: ${problems.join('; ')}`);
  }
  return config;
}
