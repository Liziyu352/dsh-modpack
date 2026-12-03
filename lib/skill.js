/**
 * Skill registration.
 *
 * The skill body lives in `skills/dsh-modpack.md` so it can be edited like a
 * document, but it is registered through `ctx.skills.register()` rather than
 * being discovered from a directory (decision Q4 / docs/v1-08 §4.1):
 *
 *   - a package's `skills/` directory only works when the profile happens to
 *     have that path configured as a skill source, which most do not;
 *   - `skills.register()` is DSH's own API and makes the skill visible once, in
 *     every profile that loads this plugin.
 *
 * The frontmatter is split off here rather than imported as a Markdown string
 * so the file stays valid for any other consumer that reads it as a skill file.
 */
import { readFileSync } from 'node:fs'

/** The skill's registered name. */
export const SKILL_NAME = 'dsh-modpack'

/** The absolute path of the skill body, resolved relative to this module. */
const SKILL_PATH = new URL('../skills/dsh-modpack.md', import.meta.url)

/**
 * Split YAML-ish frontmatter from a Markdown body.
 *
 * Supports exactly what the skill needs — `key: value` lines between `---`
 * fences, with multi-line values folded by a leading-space continuation — and
 * refuses nothing: a file without frontmatter returns the whole text as the
 * body.
 *
 * @param text - the file's contents.
 * @returns `{ frontmatter, body }`.
 */
export function splitFrontmatter(text) {
  const normalized = text.replace(/\r\n/g, '\n')
  if (!normalized.startsWith('---\n')) return { frontmatter: {}, body: normalized }
  const end = normalized.indexOf('\n---\n', 3)
  if (end === -1) return { frontmatter: {}, body: normalized }
  const head = normalized.slice(4, end)
  const body = normalized.slice(end + 5)
  const frontmatter = {}
  let key = null
  for (const raw of head.split('\n')) {
    if (raw.trim() === '') continue
    if (/^\s+/.test(raw) && key !== null) {
      frontmatter[key] = `${frontmatter[key] === undefined ? '' : `${frontmatter[key]} `}${raw.trim()}`
      continue
    }
    const match = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(raw)
    if (match === null) continue
    key = match[1]
    frontmatter[key] = match[2].trim().replace(/^['"]|['"]$/g, '')
  }
  return { frontmatter, body }
}

/**
 * Read and register the skill.
 *
 * @param ctx - a context that has `skills`.
 * @returns the registration handle, or null when the body could not be read.
 */
export function registerSkill(ctx) {
  let text
  try {
    text = readFileSync(SKILL_PATH, 'utf8')
  } catch (error) {
    ctx.logger?.warn?.(`dsh-modpack: could not read ${String(SKILL_PATH)}: ${error?.message ?? error}`)
    return null
  }
  const { frontmatter, body } = splitFrontmatter(text)
  return ctx.skills.register({
    name: SKILL_NAME,
    description: frontmatter.description ?? 'Package this DSH profile\'s plugins and configuration into a git repository, or install such a package.',
    ...(frontmatter.whenToUse === undefined ? {} : { whenToUse: frontmatter.whenToUse }),
    content: body.trim(),
    source: 'plugin',
    invocation: { modelInvocable: true, userInvocable: true },
  })
}
