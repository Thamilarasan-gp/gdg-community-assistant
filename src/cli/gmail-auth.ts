import fs from 'node:fs';
import { loadGmailEnv } from '../config/env.js';
import { authorizeGmail } from '../gmail/oauth.js';

function resolveCredentialsPath(configuredPath: string): string {
  if (fs.existsSync(configuredPath)) {
    return configuredPath;
  }
  if (configuredPath === './credentials.json' && fs.existsSync('./credentials.json.json')) {
    return './credentials.json.json';
  }
  return configuredPath;
}

async function main(): Promise<void> {
  const gmailEnv = loadGmailEnv();
  const credentialsPath = resolveCredentialsPath(gmailEnv.credentialsPath);

  console.log(`Starting read-only Gmail OAuth using credentials at "${credentialsPath}"...`);
  await authorizeGmail({
    credentialsPath,
    tokenPath: gmailEnv.tokenPath,
    allowInteractiveAuth: true,
  });

  console.log(`Gmail authorization succeeded. Token saved to "${gmailEnv.tokenPath}".`);
}

main().catch((error: unknown) => {
  console.error('Gmail OAuth failed:', error instanceof Error ? error.message : String(error));
  process.exit(1);
});
