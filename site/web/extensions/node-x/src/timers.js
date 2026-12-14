// The setTimeout and clearTimeout esbuild's browser build gets (build.ts puts them in that one module's scope).
// With worker: false, every message between the JS side and esbuild's Go side goes through setTimeout(fn, 0), and
// browsers stretch zero-delay timers that keep scheduling each other to at least 4ms. A package made of hundreds of
// small files (es-toolkit) takes a few messages per file, so bundling it spent seconds just waiting on timers. Here
// zero-delay ones run as message-channel tasks, which aren't stretched; longer ones are ordinary timers.
const channel = new MessageChannel()
const queued = new Map()
let next = 0
channel.port1.onmessage = ({ data: id }) => {
  const run = queued.get(id)
  if (!run) return
  queued.delete(id)
  run()
}

export function setTimeout(fn, ms, ...args) {
  if (ms > 0) return { timer: globalThis.setTimeout(fn, ms, ...args) }
  const id = ++next
  queued.set(id, () => fn(...args))
  channel.port2.postMessage(id)
  return { id }
}

export function clearTimeout(t) {
  if (!t) return
  if ('timer' in t) globalThis.clearTimeout(t.timer)
  else queued.delete(t.id)
}
