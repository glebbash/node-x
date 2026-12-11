#!/usr/bin/env -S node-x --node=24
import express from "npm:express@5.1.0"
import type { Request, Response } from "npm:express@5.1.0"
import { z } from "npm:zod@3.25.76"

interface Greeting {
  hello: string
  count: number
}

const Query = z.object({ name: z.string().default("world") })

const app = express()
app.get("/", (req: Request, res: Response) => {
  const { name } = Query.parse(req.query)
  const body: Greeting = { hello: name, count: name.length }
  res.json(body)
})

const server = app.listen(0, async () => {
  const addr = server.address()
  const port = typeof addr === "object" && addr ? addr.port : 0
  const r = await fetch(`http://127.0.0.1:${port}/?name=${process.argv[2] ?? "ts"}`)
  console.log("node", process.version, "->", await r.json())
  server.close()
})
