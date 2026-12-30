'use strict';
// Utilidades comuns às três telas.

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
// Atributos data-act / data-json dos botões.
function act(name, args) {
  return `data-act="${esc(name)}" data-json="${esc(JSON.stringify(args || {}))}"`;
}

// Redesenha a tela preservando o que a pessoa está digitando.
function paint(root, html, force) {
  if (root.__html === html) return;
  const active = document.activeElement;
  const typing = active && root.contains(active) && ['INPUT', 'TEXTAREA', 'SELECT'].includes(active.tagName);
  if (typing && !force) return; // espera a pessoa terminar de digitar
  const keep = {};
  root.querySelectorAll('input[id],textarea[id],select[id]').forEach((el) => { keep[el.id] = el.type === 'checkbox' ? el.checked : el.value; });
  const open = {};
  root.querySelectorAll('details[id]').forEach((d) => { open[d.id] = d.open; });
  const y = window.scrollY;
  root.innerHTML = html;
  root.__html = html;
  for (const id of Object.keys(keep)) {
    const el = document.getElementById(id);
    if (!el || el.dataset.fresh != null) continue;
    if (el.type === 'checkbox') el.checked = keep[id];
    else if (el.tagName === 'SELECT') { if ([...el.options].some((o) => o.value === keep[id])) el.value = keep[id]; }
    else el.value = keep[id];
  }
  for (const id of Object.keys(open)) { const d = document.getElementById(id); if (d) d.open = open[id]; }
  window.scrollTo(0, y);
}

async function request(method, url, headers, body) {
  const res = await fetch(url, {
    method, cache: 'no-store',
    headers: Object.assign({ 'Content-Type': 'application/json' }, headers || {}),
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = {};
  try { data = await res.json(); } catch (e) { /* resposta vazia */ }
  if (!res.ok) {
    const err = new Error((data.error && data.error.pt) || 'Erro');
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

let toastTimer = null;
function toast(text, isError) {
  let el = document.getElementById('toast');
  if (!el) { el = document.createElement('div'); el.id = 'toast'; el.setAttribute('role', 'status'); document.body.appendChild(el); }
  el.className = 'toast' + (isError ? ' err' : '');
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, isError ? 5000 : 4000);
}
