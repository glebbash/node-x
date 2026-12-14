// node-x's own script rules (src/script.rs compiled to wasm, see site/web/core).
// Works in the extension host and, with loadSync, in the TypeScript server worker.

const enc = new TextEncoder()
const dec = new TextDecoder()

function wrap(instance) {
  const x = instance.exports
  const call = (fn, text) => {
    const bytes = enc.encode(text)
    const ptr = x.alloc(bytes.length)
    new Uint8Array(x.memory.buffer, ptr, bytes.length).set(bytes)
    const out = fn(ptr, bytes.length)
    const len = new DataView(x.memory.buffer).getUint32(out, true)
    const json = dec.decode(new Uint8Array(x.memory.buffer, out + 4, len))
    x.dealloc(out, len + 4)
    return JSON.parse(json)
  }
  return {
    /** { nodeX, node, web, flags, pins: [{name, spec}], hash, error } */
    analyze: (source) => call(x.analyze, source),
    /** { node, web, flags, used } */
    parseFlags: (args) => call(x.parse_flags, args.join('\0')),
  }
}

export async function load(url) {
  const res = await fetch(url)
  const { instance } = await WebAssembly.instantiate(await res.arrayBuffer(), {})
  return wrap(instance)
}

/** Synchronous, for the TypeScript server's worker (a worker may compile small modules synchronously). */
export function loadSync(url) {
  const xhr = new XMLHttpRequest()
  xhr.open('GET', url, false)
  xhr.responseType = 'arraybuffer'
  xhr.send()
  if (xhr.status !== 200) throw new Error(`can't load ${url}: ${xhr.status}`)
  return wrap(new WebAssembly.Instance(new WebAssembly.Module(xhr.response), {}))
}
