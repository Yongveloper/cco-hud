import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

/**
 * Claude Code keeps each account in its own config dir when CLAUDE_CONFIG_DIR is set
 * (e.g. one dir per profile). Everything account-specific must follow it.
 */
export function claudeConfigDir(): string {
  return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
}

/** Global state file holding `oauthAccount`: ~/.claude.json, or $CLAUDE_CONFIG_DIR/.claude.json */
export function claudeStatePath(): string {
  const custom = process.env.CLAUDE_CONFIG_DIR;
  return custom ? path.join(custom, '.claude.json') : path.join(os.homedir(), '.claude.json');
}

/** macOS keychain service: Claude Code suffixes sha256(CLAUDE_CONFIG_DIR)[:8] for custom dirs */
export function keychainService(): string {
  const custom = process.env.CLAUDE_CONFIG_DIR;
  if (!custom) return 'Claude Code-credentials';
  const hash = crypto.createHash('sha256').update(custom).digest('hex').slice(0, 8);
  return `Claude Code-credentials-${hash}`;
}
