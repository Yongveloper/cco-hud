import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { userInfo } from 'node:os';
import { debugError, debugTrace } from './errors.js';
import { claudeConfigDir, keychainService } from './paths.js';
import { execFileAsync } from './exec.js';
import { EXEC_TIMEOUT_MS } from '../constants.js';

export async function getCredentials(): Promise<string | null> {
  try {
    if (process.platform === 'darwin') {
      return await getCredentialsFromKeychain();
    }
    return await getCredentialsFromFile();
  } catch {
    return null;
  }
}

async function getCredentialsFromKeychain(): Promise<string | null> {
  // Claude Code stores its entry under the login user. A second entry with the same
  // service can exist (seen: account "unknown" holding an empty token), and a
  // service-only lookup returns whichever comes first — so ask for ours, then fall back.
  const user = loginUser();
  const token =
    (user ? await readKeychainToken(['-a', user]) : null) ?? (await readKeychainToken([]));
  if (token) {
    debugTrace('cred', 'keychain ok');
    return token;
  }
  debugTrace('cred', 'file fallback');
  return await getCredentialsFromFile();
}

function loginUser(): string {
  try {
    return process.env.USER || userInfo().username;
  } catch {
    return '';
  }
}

async function readKeychainToken(accountArgs: string[]): Promise<string | null> {
  try {
    const result = await execFileAsync(
      'security',
      ['find-generic-password', '-s', keychainService(), ...accountArgs, '-w'],
      { encoding: 'utf-8', timeout: EXEC_TIMEOUT_MS }
    );
    return JSON.parse(result.trim())?.claudeAiOauth?.accessToken || null;
  } catch (e) {
    debugError('keychain read', e);
    return null;
  }
}

async function getCredentialsFromFile(): Promise<string | null> {
  try {
    const credPath = join(claudeConfigDir(), '.credentials.json');

    // Verify file permissions: reject if group/other have any access
    const fileStat = await stat(credPath);
    if ((fileStat.mode & 0o077) !== 0) {
      process.stderr.write(
        `[cco-hud] WARNING: ${credPath} has insecure permissions (${(fileStat.mode & 0o777).toString(8)}). Expected 0600.\n`
      );
      if (process.env.CLAUDE_HUD_STRICT_PERMS === '1') return null;
    }

    const content = await readFile(credPath, 'utf-8');
    const creds = JSON.parse(content);
    return creds?.claudeAiOauth?.accessToken ?? null;
  } catch (e) {
    debugError('credentials file', e);
    return null;
  }
}
