'use strict';

const el = id => document.getElementById(id);
const video = el('video');
let provider = null, kind = 'live', listings = [], cache = new Map(), favorites = new Set(), favoriteKey = '';
let catalogVersion = 0, playbackVersion = 0, favoritesOnly = false, limit = 60;
let playing = null, seasons = new Map();

async function getConfiguration() {
  if (!/^https?:$/.test(location.protocol)) return null;
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), 3500);
  try {
    const r = await fetch('./aerial-provider.json', { cache:'no-store', signal:stop.signal });
    if (!r.ok || !r.headers.get('content-type')?.includes('application/json')) return null;
    const config = await r.json();
    return config.version === 3 ? config : null;
  } catch { return null; } finally { clearTimeout(timer); }
}
const configured = getConfiguration();
configured.then(config => {
  if (!config || !window.isSecureContext) {
    el('loginError').textContent = 'Start the connector with node server.mjs and open its address. Remote access requires HTTPS.';
    el('login').querySelectorAll('input,button').forEach(field => field.disabled = true);
    return;
  }
  if (config.server) { el('server').value = config.server; el('server').readOnly = true; }
  el('connect').disabled = false;
});

function make(tag, text) {
  const element = document.createElement(tag);
  if (text != null) element.textContent = text;
  return element;
}
function favoriteId(item) { return item.kind + '/' + item.id; }
function saveFavorites() {
  try { localStorage.setItem(favoriteKey, JSON.stringify([...favorites])); } catch { /* Session state stays available. */ }
}
let categoryNames = [];
const category = el('category'), filter = el('categoryFilter'), menu = el('categoryMenu');
function showCategoryOptions() {
  const text = filter.value.toLocaleLowerCase().trim();
  const matches = categoryNames.filter(name => name.toLocaleLowerCase().includes(text));
  const options = document.createDocumentFragment();
  for (const name of ['',...matches]) {
    const button = make('button',name || 'All categories');
    button.setAttribute('aria-pressed',String(name === category.value));
    button.onclick = () => {
      category.value = name; category.textContent = name || 'All categories';
      limit = 60; closeCategories(true); draw();
    };
    options.append(button);
  }
  if (!matches.length) options.append(make('p','No matching categories'));
  el('categoryOptions').replaceChildren(options);
  el('categoryOptions').scrollTop = 0;
}
function closeCategories(focus=false) {
  menu.hidden = true; category.setAttribute('aria-expanded','false'); filter.value = '';
  if (focus) category.focus();
}
category.onclick = () => {
  if (!menu.hidden) { closeCategories(); return; }
  menu.hidden = false; category.setAttribute('aria-expanded','true');
  showCategoryOptions(); filter.focus();
};
filter.oninput = showCategoryOptions;
menu.onkeydown = event => {
  const buttons = [...el('categoryOptions').querySelectorAll('button')];
  const current = buttons.indexOf(document.activeElement);
  if (event.key === 'Escape') closeCategories(true);
  else if (event.key === 'ArrowDown') buttons[Math.min(buttons.length-1,current+1)]?.focus();
  else if (event.key === 'ArrowUp') (buttons[current-1] || filter).focus();
  else if (event.key === 'Enter' && document.activeElement === filter) buttons[filter.value.trim() ? 1 : 0]?.click();
  else return;
  event.preventDefault();
};
for (const event of ['pointerdown','focusin']) document.addEventListener(event,e => {
  if (!menu.hidden && !el('categoryPicker').contains(e.target)) closeCategories();
});
function updateCategories() {
  closeCategories();
  categoryNames = [...new Set(listings.flatMap(item=>item.categories))].sort((a,b)=>a.localeCompare(b));
  if (!categoryNames.includes(category.value)) category.value = '';
  category.textContent = category.value || 'All categories';
}
function draw() {
  const q = el('search').value.trim().toLowerCase(), group = el('category').value;
  const matches = listings.filter(item => (!group || item.categories.includes(group)) &&
    (!favoritesOnly || favorites.has(favoriteId(item))) && (!q || item.name.toLowerCase().includes(q)));
  const fragment = document.createDocumentFragment();
  for (const item of matches.slice(0, limit)) {
    const row = make('li'), pick = make('button'), thumb = make('span'), text = make('span'), star = make('button');
    thumb.className = 'thumb'; thumb.textContent = item.name.slice(0,1);
    if (/^\/art\/[A-Za-z0-9_-]+$/.test(item.image)) {
      const img = make('img'); img.loading = 'lazy'; img.alt = ''; img.referrerPolicy = 'no-referrer';
      img.onerror = () => { thumb.textContent = item.name.slice(0,1); };
      img.src = item.image; thumb.replaceChildren(img);
    }
    text.className = 'record'; text.append(make('strong', item.name), make('small', item.categories.join(' · ')));
    pick.className = 'pick'; pick.append(thumb,text); pick.onclick = () => openItem(item);
    const id = favoriteId(item);
    function paintStar() {
      const saved = favorites.has(id);
      star.textContent = saved ? '★' : '☆';
      star.setAttribute('aria-label', (saved ? 'Remove from favorites: ' : 'Add to favorites: ') + item.name);
      star.setAttribute('aria-pressed', String(saved));
    }
    star.className = 'star'; paintStar();
    star.onclick = () => { if (favorites.has(id)) favorites.delete(id); else favorites.add(id); saveFavorites(); if (favoritesOnly) draw(); else paintStar(); };
    row.append(pick,star); fragment.append(row);
  }
  el('items').replaceChildren(fragment); el('more').hidden = matches.length <= limit;
  el('notice').textContent = matches.length ? matches.length.toLocaleString() + (matches.length === 1 ? ' title' : ' titles') :
    listings.length ? (favoritesOnly ? 'No favorites match this view.' : 'No matching titles.') : 'Your provider returned no titles in this section.';
}
async function openSection(next, refresh = false) {
  const version = ++catalogVersion;
  const switched = next !== kind; kind = next;
  el('sectionTitle').textContent = sections[kind].label;
  document.querySelectorAll('[data-kind]').forEach(b => { const active = b.dataset.kind === kind; b.classList.toggle('active',active); b.setAttribute('aria-pressed',String(active)); });
  if (switched) { el('search').value = ''; el('category').value = ''; }
  limit = 60; listings = []; el('items').replaceChildren(); el('more').hidden = true; el('notice').textContent = 'Loading from your server…';
  try {
    const items = !refresh && cache.has(kind) ? cache.get(kind) : await provider.catalog(kind);
    if (version !== catalogVersion) return;
    listings = items; cache.set(kind,items); updateCategories(); draw();
  } catch (e) { if (version === catalogVersion) { updateCategories(); el('notice').textContent = e.message; } }
}
el('login').onsubmit = async event => {
  event.preventDefault(); if (el('connect').disabled) return;
  el('loginError').textContent = ''; el('connect').disabled = true; el('connect').textContent = 'Connecting…';
  let candidate;
  try {
    const config = await configured;
    if (!config) throw Error('Start the Aerial connector.');
    const url = normalizeServer(el('server').value), username = el('username').value.trim();
    candidate = new Provider(url);
    await candidate.authenticate(username,el('password').value);
    provider = candidate; el('password').value = '';
    const account = JSON.stringify([url,username]);
    const digest = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(account));
    favoriteKey = 'aerial-favorites-v3/'+Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join('');
    try {
      const old = 'aerial-favorites-v2/'+account;
      const saved = localStorage.getItem(favoriteKey) || localStorage.getItem(old) || '[]';
      favorites = new Set(JSON.parse(saved));
      if (localStorage.getItem(old)) { localStorage.setItem(favoriteKey,saved); localStorage.removeItem(old); }
    } catch { favorites = new Set(); }
    el('entry').hidden = true; el('library').hidden = false; el('logout').hidden = false;
    el('status').textContent = 'Connected'; el('serverName').textContent = new URL(url).host;
    await openSection('live');
  } catch (e) { el('password').value = ''; el('loginError').textContent = e.message; }
  finally { el('connect').disabled = false; el('connect').textContent = 'Connect'; }
};
el('reveal').onclick = () => {
  const showing = el('password').type === 'password';
  el('password').type = showing ? 'text' : 'password'; el('reveal').textContent = showing ? 'Hide' : 'Show';
  el('reveal').setAttribute('aria-label', showing ? 'Hide password' : 'Show password'); el('reveal').setAttribute('aria-pressed',String(showing));
};
const player = new MediaPlayer(video);
function stopPlayback() {
  playbackVersion++; playing = null; player.stop();
  el('screen').hidden = true; el('playerStatus').textContent = ''; el('retry').hidden = true;
}
async function play(item) {
  stopPlayback(); playing = item;
  el('watchTitle').textContent = item.name; el('screen').hidden = false;
  try { await player.open(item,provider.stream(item)); }
  catch (error) { if (playing === item) el('playerStatus').textContent = error.message; }
}
function renderEpisodes() {
  const episodes = seasons.get(el('season').value) || [];
  const buttons = episodes.map(item => { const b = make('button',item.name); b.onclick = () => play(item); return b; });
  el('episodeList').replaceChildren(...buttons);
}
async function openItem(item) {
  stopPlayback(); el('episodes').hidden = true; el('watchTitle').textContent = item.name; el('viewer').showModal();
  if (item.kind !== 'series') { await play(item); return; }
  const version = playbackVersion; el('playerStatus').textContent = 'Loading episodes…';
  try {
    const result = await provider.episodes(item.id); if (version !== playbackVersion) return;
    seasons = result; const keys = [...seasons.keys()].sort((a,b) => a.localeCompare(b,undefined,{numeric:true}));
    el('playerStatus').textContent = keys.length ? '' : 'The server returned no episodes for this series.';
    el('episodes').hidden = !keys.length; el('season').replaceChildren(...keys.map(k => new Option('Season ' + k,k))); renderEpisodes();
  } catch (e) { if (version === playbackVersion) el('playerStatus').textContent = e.message; }
}
el('season').onchange = renderEpisodes; el('close').onclick = () => el('viewer').close();
el('viewer').onclose = stopPlayback; el('retry').onclick = () => { if (playing) play(playing); };
el('tabs').onclick = e => { const target = e.target.closest('[data-kind]'); if (target) openSection(target.dataset.kind); };
el('refresh').onclick = () => openSection(kind,true);
el('search').oninput = () => { if (!cache.has(kind)) return; limit = 60; draw(); };
el('favorites').onclick = () => { favoritesOnly = !favoritesOnly; el('favorites').setAttribute('aria-pressed',String(favoritesOnly)); if (cache.has(kind)) draw(); };
el('more').onclick = () => { limit += 60; draw(); };
el('logout').onclick = async () => {
  catalogVersion++; const logout = provider?.disconnect(); provider = null; el('connect').disabled = true; stopPlayback(); cache.clear(); listings = []; seasons.clear(); favorites.clear(); favoriteKey = '';
  el('search').value = ''; updateCategories(); el('categoryOptions').replaceChildren(); el('username').value = ''; el('items').replaceChildren(); el('episodeList').replaceChildren(); el('season').replaceChildren();
  el('password').type = 'password'; el('reveal').textContent = 'Show'; el('reveal').setAttribute('aria-label','Show password'); el('reveal').setAttribute('aria-pressed','false');
  favoritesOnly = false; el('favorites').setAttribute('aria-pressed','false'); el('entry').hidden = false; el('library').hidden = true;
  el('logout').hidden = true; el('status').textContent = 'Personal IPTV player'; el('username').focus(); await logout; el('connect').disabled = false;
};
if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
  window.addEventListener('load', () => navigator.serviceWorker.register('./sw.js').catch(() => {}));
}

