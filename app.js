'use strict';

const el = id => document.getElementById(id);
const video = el('video');
let provider = null, kind = 'live', listings = [], cache = new Map(), favorites = new Set(), favoriteKey = '';
let catalogVersion = 0, playbackVersion = 0, favoritesOnly = false, limit = 60;
let hls = null, hlsLibrary = null, playing = null, seasons = new Map();

async function getConfiguration() {
  if (!/^https?:$/.test(location.protocol)) return null;
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), 3500);
  try {
    const r = await fetch('./aerial-provider.json', { cache:'no-store', signal:stop.signal });
    if (!r.ok || !r.headers.get('content-type')?.includes('application/json')) return null;
    const config = await r.json();
    return config.server ? normalizeServer(config.server) : null;
  } catch { return null; } finally { clearTimeout(timer); }
}
const configured = getConfiguration();
configured.then(server => { if (server) { el('server').value = server; el('server').readOnly = true; } });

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
  const names = new Set();
  for (const item of listings) for (const name of item.categories) names.add(name);
  categoryNames = [...names].sort((a,b)=>a.localeCompare(b));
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
    if (item.image) {
      const img = make('img'); img.loading = 'lazy'; img.alt = ''; img.referrerPolicy = 'no-referrer';
      img.onerror = () => { thumb.textContent = item.name.slice(0,1); };
      img.crossOrigin = 'anonymous'; img.src = item.image; thumb.replaceChildren(img);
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
  provider.cancelCatalog();
  const switched = next !== kind; kind = next;
  el('sectionTitle').textContent = sections[kind].label;
  document.querySelectorAll('[data-kind]').forEach(b => { const active = b.dataset.kind === kind; b.classList.toggle('active',active); b.setAttribute('aria-pressed',String(active)); });
  if (switched) { el('search').value = ''; el('category').value = ''; }
  limit = 60; listings = []; el('items').replaceChildren(); el('more').hidden = true; el('notice').textContent = 'Loading from your server…';
  try {
    const items = !refresh && cache.has(kind) ? cache.get(kind) : await provider.catalog(kind,count=>{
      if (version === catalogVersion) el('notice').textContent = 'Loading '+count.toLocaleString()+' titles...';
    });
    if (version !== catalogVersion) return;
    listings = items; cache.set(kind,items); updateCategories(); draw();
  } catch (e) { if (version === catalogVersion) { updateCategories(); el('notice').textContent = e.message; } }
}
el('login').onsubmit = async event => {
  event.preventDefault(); if (el('connect').disabled) return;
  el('loginError').textContent = ''; el('connect').disabled = true; el('connect').textContent = 'Connecting…';
  let candidate;
  try {
    const fixed = await configured, url = normalizeServer(el('server').value);
    const relay = fixed && fixed === url ? new URL('./upstream', location.href).href : null;
    if (!relay && location.protocol === 'https:' && url.startsWith('http:')) throw Error('Use the provider’s HTTPS address, or run the included connector for an HTTP provider.');
    candidate = new Provider(url,el('username').value,el('password').value,relay);
    await candidate.authenticate(); provider = candidate;
    const policy = document.createElement('meta');
    policy.httpEquiv = 'Content-Security-Policy';
    policy.content = "img-src 'self' file: "+new URL(url).origin;
    if (relay) policy.content += "; connect-src 'self' blob:; media-src 'self' blob:";
    document.head.append(policy);
    el('password').value = ''; favoriteKey = 'aerial-favorites-v2/' + JSON.stringify([url,provider.username]);
    try { favorites = new Set(JSON.parse(localStorage.getItem(favoriteKey) || '[]')); } catch { favorites = new Set(); }
    el('entry').hidden = true; el('library').hidden = false; el('logout').hidden = false;
    el('status').textContent = 'Connected'; el('serverName').textContent = new URL(url).host;
    await openSection('live');
  } catch (e) { candidate?.disconnect(); el('password').value = ''; el('loginError').textContent = e.message; }
  finally { el('connect').disabled = false; el('connect').textContent = 'Connect'; }
};
el('reveal').onclick = () => {
  const showing = el('password').type === 'password';
  el('password').type = showing ? 'text' : 'password'; el('reveal').textContent = showing ? 'Hide' : 'Show';
  el('reveal').setAttribute('aria-label', showing ? 'Hide password' : 'Show password'); el('reveal').setAttribute('aria-pressed',String(showing));
};
const player = new MediaPlayer();
function stopPlayback() {
  player.stop();
  playbackVersion++; playing = null; if (hls) { hls.destroy(); hls = null; }
  video.onerror = null; video.pause(); video.removeAttribute('src'); video.load();
  el('screen').hidden = true; el('playerStatus').textContent = ''; el('retry').hidden = true;
}
function libraryHls() {
  if (window.Hls) return Promise.resolve(window.Hls);
  if (!hlsLibrary) hlsLibrary = new Promise((resolve,reject) => {
    const script = make('script'); script.src = 'hls.light.min.js';
    script.onload = () => resolve(window.Hls);
    script.onerror = () => { hlsLibrary = null; script.remove(); reject(Error('The HLS player could not load. Try again.')); };
    document.head.append(script);
  });
  return hlsLibrary;
}
async function play(item) {
  stopPlayback(); const version = playbackVersion; playing = item;
  el('watchTitle').textContent = item.name; el('screen').hidden = false; el('playerStatus').textContent = 'Opening stream…';
  video.hidden = item.kind !== 'live';
  if (item.kind !== 'live') {
    await player.open(provider.stream(item));
    return;
  }
  function failed(message) {
    if (version !== playbackVersion) return;
    if (hls) { hls.destroy(); hls = null; }
    video.onerror = null; el('playerStatus').textContent = message; el('retry').hidden = false;
  }
  try {
    const url = provider.stream(item), isHls = item.kind === 'live' || item.ext === 'm3u8';
    const apple = /iPhone|iPad|Macintosh/.test(navigator.userAgent) && !/Chrome\/|Edg\//.test(navigator.userAgent);
    if (isHls && !(apple && video.canPlayType('application/vnd.apple.mpegurl'))) {
      const Hls = await libraryHls(); if (version !== playbackVersion) return;
      if (Hls?.isSupported()) {
        hls = new Hls({backBufferLength:20,maxBufferLength:18,capLevelToPlayerSize:true});
        hls.on(Hls.Events.ERROR, (_,info) => { if (info.fatal) failed('The stream could not be played. Check provider access and stream compatibility.'); });
        hls.attachMedia(video); hls.loadSource(url);
      } else if (video.canPlayType('application/vnd.apple.mpegurl')) video.src = url;
      else throw Error('This browser cannot play HLS.');
    } else video.src = url;
    video.onerror = () => failed('Playback failed. Check the stream format, provider connection and account connection limit.');
    await video.play(); if (version === playbackVersion && el('retry').hidden) el('playerStatus').textContent = '';
  } catch (e) {
    if (version !== playbackVersion) return;
    if (e.name === 'NotAllowedError') el('playerStatus').textContent = 'Press Play in the video controls.';
    else if (el('retry').hidden) failed(e.name === 'NotSupportedError' ? 'This stream format is unsupported by your browser.' : e.message);
  }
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
el('logout').onclick = () => {
  catalogVersion++; provider?.disconnect(); stopPlayback(); location.reload();
};
if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
  window.addEventListener('load', () => navigator.serviceWorker.register('./sw.js').catch(() => {}));
}

