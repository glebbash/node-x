// Maps "blob:...:line:col" in stack traces back to the script's own files, with the bundle's source map.
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const VAL = Object.fromEntries([...B64].map((c, i) => [c, i]))

export function parseMap(map) {
  const lines = []
  let src = 0, sl = 0, sc = 0
  for (const line of map.mappings.split(';')) {
    const segs = []
    let col = 0
    for (const seg of line.split(',')) {
      if (!seg) continue
      const v = []
      let shift = 0, value = 0
      for (const ch of seg) {
        const d = VAL[ch]
        value += (d & 31) << shift
        if (d & 32) shift += 5
        else {
          v.push(value & 1 ? -(value >>> 1) : value >>> 1)
          value = shift = 0
        }
      }
      col += v[0]
      if (v.length >= 4) {
        src += v[1]; sl += v[2]; sc += v[3]
        segs.push([col, src, sl, sc])
      }
    }
    lines.push(segs)
  }
  return { lines, sources: map.sources }
}

/** 1-based line, 1-based column in the bundle -> { source, line, column } (1-based) or null */
export function lookup(m, line, column) {
  const segs = m.lines[line - 1]
  if (!segs || !segs.length) return null
  let best = null
  for (const s of segs) {
    if (s[0] <= column - 1) best = s
    else break
  }
  best ??= segs[0]
  return { source: m.sources[best[1]], line: best[2] + 1, column: best[3] + 1 }
}
