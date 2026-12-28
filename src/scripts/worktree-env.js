import { parseEnv } from 'node:util'

/**
 * Preserve unrelated dotenv settings and replace managed worktree database settings.
 * @param {string} source - Contents of the main checkout's `.env`.
 * @param {Record<string, string>} overrides - Worktree-specific connection and ownership settings.
 * @returns {string} Contents for the new worktree's `.env`.
 */
export function worktreeEnv (source, overrides) {
  const assignments = /^[\t ]*(?:export[\t ]+)?([\w.-]+)[\t ]*=[\t ]*(?:"[^"]*"|'[^']*'|`[^`]*`|[^\r\n]*)[^\r\n]*(?:\r?\n|$)/gm
  const preserved = source.replace(assignments, (match, key) => Object.hasOwn(overrides, key) ? '' : match)
  let result = `${preserved}\n\n# Local worktree database (used by the app and Postgrator)\n`
  for (const [key, value] of Object.entries(overrides)) {
    const quote = ['"', "'", '`'].find(quote => !value.includes(quote))
    if (!quote) throw new Error(`Cannot quote ${key} in the worktree .env.`)
    result += `${key}=${quote}${value}${quote}\n`
  }
  const parsed = parseEnv(result)
  if (Object.entries(overrides).some(([key, value]) => parsed[key] !== value)) {
    throw new Error('Could not write database settings safely to the worktree .env.')
  }
  return result
}
