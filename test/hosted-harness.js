'use strict';
// Imita o Vercel no Mac: páginas de public/ com endereço limpo, e /api/* reescrito para a função.
// O banco é de mentira (memória). Serve só para os testes.
process.env.JACK_STORE = 'memory';
process.env.JACK_PIN = '246810';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const hosted = require('../lib/hosted.js');
const { getStore } = require('../lib/store.js');

const PUBLIC = path.join(__dirname, '..', 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (url.pathname.startsWith('/api/')) {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      url.searchParams.set('__route', url.pathname.slice(5));
      url.pathname = '/api';
      const out = await hosted.fetch(new Request(url, {
        method: req.method,
        headers: req.headers,
        body: req.method === 'POST' ? Buffer.concat(chunks) : undefined,
      }));
      res.writeHead(out.status, Object.fromEntries(out.headers));
      return res.end(Buffer.from(await out.arrayBuffer()));
    }
    const name = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    const file = [name, `${name}.html`].map((n) => path.join(PUBLIC, n)).find((f) => f.startsWith(PUBLIC) && fs.existsSync(f) && fs.statSync(f).isFile());
    if (!file) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end('{}'); }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
    return res.end(fs.readFileSync(file));
  } catch (e) {
    console.error(e);
    res.writeHead(500); res.end('{}');
  }
});

// Mexe direto na partida guardada, como o teste faz com a memória do servidor local.
async function poke(fn) {
  const store = getStore();
  const got = await store.read();
  const state = JSON.parse(got.json);
  fn(state);
  const ok = await store.cas(got.version, JSON.stringify(state), String(Number(got.version) + 1));
  if (!ok) throw new Error('poke: conflito');
  hosted._reset();
}

module.exports = { server, poke, pin: process.env.JACK_PIN, store: getStore };
