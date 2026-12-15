// Minimal JS YAML serializer/parser fallback for Outrider task settings and CLI config import.
import type { TaskSettings } from './protocol'
import { normalizeRepo } from './git'

function formatYamlScalar(value: unknown): string {
  if (value === null) return 'null'
  if (typeof value === 'boolean' || typeof value === 'number') return String(value)
  const s = String(value)
  if (
    s === '' ||
    /^(true|false|null|yes|no|on|off|~)$/i.test(s) ||
    /^[-+]?[0-9]+(\.[0-9]+)?$/.test(s) ||
    /[:#{}[\],&*?|<>=!%@`'"\n\r]/.test(s) ||
    s.startsWith(' ') ||
    s.endsWith(' ')
  ) {
    return JSON.stringify(s)
  }
  return s
}

function renderYamlKeyValue(key: string, val: unknown, indent: number): string {
  const formattedKey = /^(on|off|yes|no|true|false|null)$/i.test(key) ? JSON.stringify(key) : key
  if (val === null || typeof val !== 'object') {
    return `${formattedKey}: ${formatYamlScalar(val)}`
  }
  if (Array.isArray(val) && val.length === 0) {
    return `${formattedKey}: []`
  }
  if (!Array.isArray(val) && Object.keys(val as Record<string, unknown>).length === 0) {
    return `${formattedKey}: {}`
  }
  return `${formattedKey}:\n${serializeSimpleYaml(val, indent + 2)}`
}

export function serializeSimpleYaml(value: unknown, indent = 0): string {
  const pad = ' '.repeat(indent)
  if (value === null || value === undefined) return 'null'
  if (typeof value !== 'object') return formatYamlScalar(value)
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]'
    return value
      .map((item) => {
        if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
          const entries = Object.entries(item as Record<string, unknown>).filter(
            ([, v]) => v !== undefined
          )
          if (entries.length === 0) return `${pad}- {}`
          const [firstKey, firstVal] = entries[0]
          const firstRendered = renderYamlKeyValue(firstKey, firstVal, indent + 2)
          const rest = entries
            .slice(1)
            .map(([k, v]) => `${' '.repeat(indent + 2)}${renderYamlKeyValue(k, v, indent + 2)}`)
          return [`${pad}- ${firstRendered}`, ...rest].join('\n')
        }
        return `${pad}- ${serializeSimpleYaml(item, indent + 2).trimStart()}`
      })
      .join('\n')
  }
  const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined)
  if (entries.length === 0) return '{}'
  return entries.map(([k, v]) => `${pad}${renderYamlKeyValue(k, v, indent)}`).join('\n')
}

function parseYamlScalar(raw: string): unknown {
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed === 'null' || trimmed === '~') return null
  if (trimmed === 'true') return true
  if (trimmed === 'false') return false
  if (trimmed === '[]') return []
  if (trimmed === '{}') return {}
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    if (trimmed.startsWith('"')) {
      try {
        return JSON.parse(trimmed)
      } catch {
        return trimmed.slice(1, -1)
      }
    }
    return trimmed.slice(1, -1).replace(/''/g, "'")
  }
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    const inner = trimmed.slice(1, -1).trim()
    if (!inner) return []
    return inner.split(',').map((part) => parseYamlScalar(part))
  }
  if (/^-?[0-9]+(\.[0-9]+)?$/.test(trimmed)) {
    return Number(trimmed)
  }
  return trimmed
}

function stripYamlComment(line: string): string {
  let inSingle = false
  let inDouble = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (ch === "'" && !inDouble) inSingle = !inSingle
    else if (ch === '"' && !inSingle && line[i - 1] !== '\\') inDouble = !inDouble
    else if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i)
    }
  }
  return line
}

export function parseSimpleYaml(text: string): TaskSettings {
  const trimmed = text.trim()
  if (!trimmed) return {}
  if (trimmed.startsWith('{')) {
    const parsed = JSON.parse(trimmed) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Settings must be a YAML mapping or JSON object')
    }
    return parsed as TaskSettings
  }

  const lines = trimmed
    .split(/\r?\n/)
    .map((raw) => stripYamlComment(raw).replace(/\s+$/, ''))
    .filter((line) => line.trim().length > 0)

  let idx = 0

  function parseBlock(minIndent: number): unknown {
    if (idx >= lines.length) return {}
    const first = lines[idx]
    const firstIndent = first.search(/\S/)
    if (firstIndent < minIndent) return {}

    if (first.trimStart().startsWith('- ') || first.trim() === '-') {
      const arr: unknown[] = []
      while (idx < lines.length) {
        const line = lines[idx]
        const ind = line.search(/\S/)
        if (ind < firstIndent) break
        if (ind > firstIndent || !(line.trimStart().startsWith('- ') || line.trim() === '-')) break
        const afterDash = line.slice(ind + 1).trimStart()
        idx++
        if (!afterDash) {
          arr.push(parseBlock(ind + 1))
          continue
        }
        const kvMatch = /^("[^"]+"|'[^']+'|[A-Za-z0-9_.-]+):\s*(.*)$/.exec(afterDash)
        if (kvMatch) {
          const obj: Record<string, unknown> = {}
          const key = String(parseYamlScalar(kvMatch[1]))
          const valStr = kvMatch[2].trim()
          obj[key] = valStr ? parseYamlScalar(valStr) : parseBlock(ind + 3)
          while (idx < lines.length) {
            const nextLine = lines[idx]
            const nextInd = nextLine.search(/\S/)
            if (nextInd <= ind) break
            const nextKv = /^("[^"]+"|'[^']+'|[A-Za-z0-9_.-]+):\s*(.*)$/.exec(nextLine.trim())
            if (!nextKv) break
            const nk = String(parseYamlScalar(nextKv[1]))
            const nv = nextKv[2].trim()
            idx++
            obj[nk] = nv ? parseYamlScalar(nv) : parseBlock(nextInd + 1)
          }
          arr.push(obj)
        } else {
          arr.push(parseYamlScalar(afterDash))
        }
      }
      return arr
    }

    const obj: Record<string, unknown> = {}
    while (idx < lines.length) {
      const line = lines[idx]
      const ind = line.search(/\S/)
      if (ind < firstIndent) break
      if (ind > firstIndent) {
        idx++
        continue
      }
      const kvMatch = /^("[^"]+"|'[^']+'|[A-Za-z0-9_.-]+):\s*(.*)$/.exec(line.trim())
      if (!kvMatch) {
        throw new Error(`Invalid YAML syntax near: ${line.trim()}`)
      }
      const key = String(parseYamlScalar(kvMatch[1]))
      const valStr = kvMatch[2].trim()
      idx++
      obj[key] = valStr ? parseYamlScalar(valStr) : parseBlock(ind + 1)
    }
    return obj
  }

  const parsed = parseBlock(0)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Settings YAML must be a mapping')
  }
  return parsed as TaskSettings
}

export function extractReposFromCliYaml(content: string): string[] {
  try {
    const parsed = parseSimpleYaml(content) as Record<string, unknown>
    const reposSection = parsed.repos as Record<string, unknown> | undefined
    const include = Array.isArray(reposSection?.include) ? reposSection.include : []
    const valid: string[] = []
    for (const entry of include) {
      if (typeof entry !== 'string') continue
      if (entry.includes('*') || entry.includes('?')) continue
      try {
        valid.push(normalizeRepo(entry))
      } catch {
        // Ignore globs or invalid entries
      }
    }
    return Array.from(new Set(valid)).sort()
  } catch {
    return []
  }
}
