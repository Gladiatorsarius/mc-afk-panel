'use strict'

const express = require('express')
const http = require('http')
const path = require('path')

const ROOT = path.join(__dirname, '..')
const DATA_DIR = process.env.PANEL_DATA_DIR || path.join(ROOT, 'data')
const SOCKET_PATH = process.env.PANEL_SOCKET || path.join(DATA_DIR, 'agent.sock')
const HOST = '127.0.0.1'
const PORT = Number(process.env.PANEL_PORT || 3005)

const app = express()
app.disable('x-powered-by')

app.use((req, res, next) => {
  res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader('X-Frame-Options', 'DENY')
  next()
})

app.use(express.json({ limit: '16kb' }))

function proxy(req, res, agentPath) {
  const body = req.body && Object.keys(req.body).length ? JSON.stringify(req.body) : null
  const headers = { accept: req.headers.accept || 'application/json' }
  if (body) {
    headers['content-type'] = 'application/json'
    headers['content-length'] = Buffer.byteLength(body)
  }
  const upstream = http.request({
    socketPath: SOCKET_PATH,
    path: agentPath,
    method: req.method,
    headers
  }, (upstreamRes) => {
    res.status(upstreamRes.statusCode || 502)
    for (const [key, value] of Object.entries(upstreamRes.headers)) {
      if (key === 'connection' || key === 'keep-alive' || key === 'transfer-encoding') continue
      res.setHeader(key, value)
    }
    upstreamRes.pipe(res)
  })
  upstream.on('error', (err) => {
    if (!res.headersSent) res.status(503).json({ error: 'agent unavailable', detail: err.message })
    else res.end()
  })
  req.on('close', () => upstream.destroy())
  if (body) upstream.write(body)
  upstream.end()
}

app.all('/api/*', (req, res) => {
  proxy(req, res, req.originalUrl.slice(4))
})

app.use(express.static(path.join(__dirname, 'public'), {
  index: 'index.html',
  setHeaders(res) {
    res.setHeader('Cache-Control', 'no-store')
  }
}))

app.use((err, req, res, next) => {
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'request body too large' })
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'invalid JSON' })
  res.status(500).json({ error: 'internal error' })
})

app.listen(PORT, HOST, () => {
  console.log(`${new Date().toISOString()} web listening on http://${HOST}:${PORT}`)
})
