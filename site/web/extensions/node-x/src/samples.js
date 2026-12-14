// What a fresh node-x web starts with. Scratch: Reset brings these back.
export const SAMPLES = {
  'hello.ts': `#!/usr/bin/env -S node-x --node=24
import chalk from 'npm:chalk@6.0.1'

const name: string = process.argv[2] ?? 'world'
console.log(\`Hello, \${chalk.green(name)}!\`)
`,

  'analyze.ts': `#!/usr/bin/env -S node-x --node=24

// Reads orders.json, prints totals per city and saves them to summary.json.

import fs from 'node:fs'
import { groupBy, sumBy, orderBy } from 'npm:es-toolkit@1.54.0'

type Order = { id: number; city: string; items: number; total: number }

const orders: Order[] = JSON.parse(fs.readFileSync('orders.json', 'utf8'))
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
`,

  'orders.json': `[
  {
    "id": 1,
    "city": "Lisbon",
    "items": 3,
    "total": 42.5
  },
  {
    "id": 2,
    "city": "Oslo",
    "items": 1,
    "total": 19.99
  },
  {
    "id": 3,
    "city": "Lisbon",
    "items": 2,
    "total": 27
  },
  {
    "id": 4,
    "city": "Kyoto",
    "items": 5,
    "total": 88.1
  },
  {
    "id": 5,
    "city": "Oslo",
    "items": 4,
    "total": 61.2
  },
  {
    "id": 6,
    "city": "Kyoto",
    "items": 1,
    "total": 12.75
  },
  {
    "id": 7,
    "city": "Lisbon",
    "items": 6,
    "total": 99.9
  }
]
`,

  'three.ts': `#!/usr/bin/env -S node-x --web
import * as THREE from 'npm:three@0.187.0';

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(
  75,
  window.innerWidth / window.innerHeight,
  0.1,
  1000
);

const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setSize(window.innerWidth, window.innerHeight);
document.body.style.margin = '0';
document.body.appendChild(renderer.domElement);

const geometry = new THREE.BoxGeometry(3, 3, 3);
const material = new THREE.MeshBasicMaterial({ color: 0x00ff00, wireframe: true });
const cube = new THREE.Mesh(geometry, material);
scene.add(cube);

camera.position.z = 5;

window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
});

function animate(): void {
  cube.rotation.x += 0.002;
  cube.rotation.y += 0.002;
  renderer.render(scene, camera);
}

renderer.setAnimationLoop(animate);
`,
}
