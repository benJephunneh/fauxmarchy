/** Canonical host settings take precedence over their legacy equivalents.
 * Preserve even an explicitly empty value, matching the original lookup.
 */
export function fauxmarchyEnv(key: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env[`FAUXMARCHY_${key}`] ?? env[`OPEN_COMPUTER_${key}`];
}
