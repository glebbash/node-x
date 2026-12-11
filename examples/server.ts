#!/usr/bin/env -S node-x --node=24
import { Hono } from "npm:hono@5.0.1"
import { serve } from "npm:@hono/node-server@2.1.11"
import { z } from "npm:zod@4.6.7"

const Query = z.object({ name: z.string().default("world") })

const app = new Hono()
app.get("/", (c) => {
  const { name } = Query.parse(c.req.query())
  return c.json({ hello: name, node: process.version })
})

serve({ fetch: app.fetch, port: Number(process.env.PORT ?? 3000) }, (info) => {
  console.log(`listening on http://localhost:${info.port}`)
})
