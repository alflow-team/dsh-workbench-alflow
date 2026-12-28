const GIT_COMMAND_LINE_CONFIG = /^GIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+)$/i

/**
 * DSH scrubs environment variable names matching /KEY|PASSWORD|SECRET|TOKEN/i
 * one-by-one. That removes GIT_CONFIG_KEY_n because it contains "KEY", while
 * GIT_CONFIG_COUNT and GIT_CONFIG_VALUE_n survive. Git then aborts before every
 * command with "missing config key GIT_CONFIG_KEY_0".
 *
 * These variables describe one atomic command-line config block. Until DSH
 * itself scrubs the block atomically, remove the whole block from the Host
 * process before any model shell is spawned. User and repository Git config
 * remain untouched.
 */
export function sanitizeGitCommandLineConfig(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const removed = Object.keys(env)
    .filter((key) => GIT_COMMAND_LINE_CONFIG.test(key))
    .sort()
  for (const key of removed) delete env[key]
  return removed
}
