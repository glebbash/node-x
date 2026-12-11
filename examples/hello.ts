#!/usr/bin/env -S node-x
import pc from "npm:picocolors@1.1.1"

const name: string = process.argv[2] ?? "world"
console.log(pc.green(`hello, ${pc.bold(name)}!`))
