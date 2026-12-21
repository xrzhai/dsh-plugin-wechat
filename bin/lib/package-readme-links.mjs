import { posix } from 'node:path'

// Check inline Markdown destinations in the README (including images).
// Reference-style links and raw HTML are outside this check.
export function missingPackageReadmeLinks(markdown, readme, packedFiles) {
  const body = markdown
    .replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?^ {0,3}\1[ \t]*(?:\n|$)/gm, '')
    .replace(/(`+)[^`\n]+\1/g, '')
  const missing = new Set()
  for (const [, angled, bare] of body.matchAll(/\]\(\s*(?:<([^>\n]+)>|([^\s)]+))/g)) {
    const target = angled ?? bare
    if (/^(?:[a-z][a-z\d+.-]*:|\/|#|\?)/i.test(target)) continue
    const pathname = target.split(/[?#]/, 1)[0]
    let decoded
    try { decoded = decodeURIComponent(pathname) } catch { decoded = pathname }
    const resolved = posix.join(posix.dirname(readme), decoded)
    const directory = resolved.replace(/\/$/, '') + '/'
    if (![...packedFiles].some(file => file === resolved || file.startsWith(directory))) {
      missing.add(target)
    }
  }
  return [...missing]
}
