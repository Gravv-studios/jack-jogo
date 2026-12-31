'use strict';
process.env.JACK_TRANSLATE = process.env.JACK_TRANSLATE || 'off'; // testes não chamam o tradutor de verdade
// Imita o Vercel no Mac: páginas de public/ com as regras do vercel.json, e /api/* reescrito para a função.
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

const REWRITES = { '/': '/index.html', '/tv': '/tv.html', '/admin': '/admin.html' };
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (url.pathname.startsWith('/api/')) {
      // igual ao vercel.json: /api/(.*) vira /api?__route=$1, e a função recebe o pedido no formato do Node
      url.searchParams.set('__route', url.pathname.slice(5));
      req.url = `/api?${url.searchParams}`;
      return hosted.listener(req, res);
    }
    const name = (REWRITES[url.pathname] || url.pathname).slice(1);
    const file = path.join(PUBLIC, name);
    if (!name || !file.startsWith(PUBLIC) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end('{}'); }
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
