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

// ------------------------------------------------------------ rostos
// Cada pessoa pode ter várias fotos; "turn" escolhe qual mostrar, para ir alternando ao longo do jogo.
function hashName(t) { let h = 0; for (const c of String(t)) h = (h * 31 + c.codePointAt(0)) % 9973; return h; }
function face(name, photos, turn, cls) {
  const list = photos || [];
  const k = cls ? ` ${cls}` : '';
  if (list.length) {
    const key = turn === 'cover' ? list[0] : list[(hashName(name) + (turn || 0)) % list.length]; // a primeira da lista é a de destaque
    return `<img class="face${k}" src="/api/photo/${esc(key)}" alt="" loading="lazy">`;
  }
  const ini = String(name || '?').trim().split(/\s+/).map((w) => w[0]).slice(0, 2).join('').toUpperCase();
  return `<span class="face none${k}" style="--h:${hashName(name) % 360}" aria-hidden="true">${esc(ini)}</span>`;
}

// Abre a galeria/câmera, corta a foto em quadrado e reduz, para subir rápido até no 4G.
// Devolve uma lista de imagens prontas (data URL JPEG).
function pickPhotos(many) {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/*';
    if (many) input.multiple = true;
    input.style.display = 'none';
    input.addEventListener('change', async () => {
      const out = [];
      for (const file of [...input.files].slice(0, 20)) { try { out.push(await shrinkPhoto(file)); } catch (e) { /* imagem que o navegador não abre */ } }
      input.remove();
      resolve(out);
    });
    input.addEventListener('cancel', () => { input.remove(); resolve([]); });
    document.body.appendChild(input);
    input.click();
  });
}
async function shrinkPhoto(file) {
  const bmp = await (window.createImageBitmap
    ? createImageBitmap(file, { imageOrientation: 'from-image' }).catch(() => createImageBitmap(file))
    : new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = URL.createObjectURL(file); }));
  const side = Math.min(bmp.width, bmp.height);
  // Corta um quadrado, puxando um pouco pra cima: rosto costuma ficar na parte alta da foto.
  const sx = (bmp.width - side) / 2;
  const sy = Math.max(0, (bmp.height - side) * 0.3);
  let size = 480;
  let quality = 0.82;
  for (let i = 0; i < 6; i += 1) {
    const c = document.createElement('canvas');
    c.width = size; c.height = size;
    c.getContext('2d').drawImage(bmp, sx, sy, side, side, 0, 0, size, size);
    const url = c.toDataURL('image/jpeg', quality);
    if (url.length < 110000) return url; // cabe no limite do servidor
    size = Math.round(size * 0.82); quality -= 0.06;
  }
  throw new Error('Foto grande demais');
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
