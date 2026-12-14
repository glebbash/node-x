// What a fresh node-x web starts with. Scratch: Reset brings these back.
export const SAMPLES = {
  'README.md': `# node-x web

Scripts here run in your browser. Nothing is uploaded and there's no account.
Files are saved in this browser only.

Open the terminal (Ctrl+\`) and try:

    ./hello.ts             a node-x script with an npm package (or press Run)
    ./hello.ts there       arguments go to process.argv
    node-x orders.ts       crunch a JSON file, write a summary next to it
    ./sketch.ts            browser code (its shebang says --web) in a preview tab
    help                   everything the shell knows

\`npm:\` imports install from the npm registry the first time a script
needs them, types included, so the editor knows about them too.

What works: most of process, fs (on these files), path, events, Buffer,
url, util, timers, fetch and anything else a browser has.
What doesn't: servers, child processes, native addons and other things
a browser can't do. Install node-x for those: https://node-x.dev
`,

  'hello.ts': `#!/usr/bin/env -S node-x --node=24
import chalk from 'npm:chalk@6.0.1'

const name: string = process.argv[2] ?? 'world'
console.log(\`Hello, \${chalk.green(name)}!\`)
`,

  'orders.ts': `#!/usr/bin/env -S node-x --node=24
// Reads orders.json, prints totals per city and saves them to summary.json.
import { readFileSync, writeFileSync } from 'node:fs'
import { groupBy, sumBy, orderBy } from 'npm:es-toolkit@1.54.0'

type Order = { id: number; city: string; items: number; total: number }

const orders: Order[] = JSON.parse(readFileSync('orders.json', 'utf8'))
const byCity = groupBy(orders, (o) => o.city)

const rows = orderBy(
  Object.entries(byCity).map(([city, list]) => ({
    city,
    orders: list.length,
    revenue: Math.round(sumBy(list, (o) => o.total) * 100) / 100,
  })),
  ['revenue'],
  ['desc'],
)

console.table(rows)
writeFileSync('summary.json', JSON.stringify(rows, null, 2) + '\\n')
console.log(\`saved \${rows.length} cities to summary.json\`)
`,

  'orders.json': JSON.stringify(
    [
      { id: 1, city: 'Lisbon', items: 3, total: 42.5 },
      { id: 2, city: 'Oslo', items: 1, total: 19.99 },
      { id: 3, city: 'Lisbon', items: 2, total: 27 },
      { id: 4, city: 'Kyoto', items: 5, total: 88.1 },
      { id: 5, city: 'Oslo', items: 4, total: 61.2 },
      { id: 6, city: 'Kyoto', items: 1, total: 12.75 },
      { id: 7, city: 'Lisbon', items: 6, total: 99.9 },
    ],
    null,
    2,
  ) + '\n',

  'sketch.ts': `#!/usr/bin/env -S node-x --web
// Browser code: press Run at the top right to see it in a preview tab. It reruns when you save.
import { createNoise3D } from 'npm:simplex-noise@4.0.3'

const canvas = document.createElement('canvas')
document.body.append(canvas)
document.body.style.margin = '0'
canvas.style.display = 'block'
const ctx = canvas.getContext('2d')!
const noise = createNoise3D()

function resize() {
  canvas.width = innerWidth
  canvas.height = innerHeight
}
addEventListener('resize', resize)
resize()

function frame(t: number) {
  const step = 18
  ctx.fillStyle = '#0d1117'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  for (let y = 0; y < canvas.height; y += step) {
    for (let x = 0; x < canvas.width; x += step) {
      const n = noise(x / 240, y / 240, t / 4000)
      ctx.fillStyle = \`hsl(\${150 + n * 60} 70% \${45 + n * 20}%)\`
      ctx.beginPath()
      ctx.arc(x, y, (n + 1) * step * 0.3, 0, Math.PI * 2)
      ctx.fill()
    }
  }
  requestAnimationFrame(frame)
}
requestAnimationFrame(frame)
`,
}
