#!/usr/bin/env -S node-x
import chalk from 'npm:chalk@5.4.1'
import chunk from 'npm:lodash@4.17.21/chunk.js'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const ms = require('npm:ms@2.1.3')
const { default: slugify } = await import('npm:@sindresorhus/slugify@2.2.1')

console.log(chalk.green('chunks:'), JSON.stringify(chunk([1, 2, 3, 4, 5], 2)))
console.log('ms:', ms('2 days'))
console.log('slug:', slugify('Hello Pinned Imports'))
console.log('args:', process.argv.slice(2).join(' '))
console.log('node_modules next to script?', (await import('node:fs')).existsSync(new URL('./node_modules', import.meta.url)))
