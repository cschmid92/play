'use strict';

const sections = {
  live: { label: 'Live TV', items: 'get_live_streams', groups: 'get_live_categories' },
  movie: { label: 'Movies', items: 'get_vod_streams', groups: 'get_vod_categories' },
  series: { label: 'Series', items: 'get_series', groups: 'get_series_categories' }
};

function normalizeServer(value) {
  let url;
  try { url = new URL(value.trim()); } catch { throw Error('Enter the full HTTP or HTTPS provider address.'); }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw Error('Enter an HTTP or HTTPS address without credentials, query or fragment.');
  }
  return url.href.replace(/\/(player_api|get)\.php\/?$/i,'').replace(/\/+$/,'');
}

const validId = value => ['string','number'].includes(typeof value) && /^[A-Za-z0-9_-]{1,64}$/.test(value);
const label = value => typeof value === 'string' ? value.slice(0,240).replace(/[\x00-\x1f\u202a-\u202e\u2066-\u2069]/g,'') : '';
function poster(value,server) {
  if (typeof value !== 'string' || !value || value.length > 1500) return '';
  try {
    const url = new URL(value,server+'/');
    if (url.origin === new URL(server).origin && !url.username && !url.password && ['http:', 'https:'].includes(url.protocol)) return url.href;
  } catch { /* An invalid poster leaves the title initial visible. */ }
  return '';
}
async function readJson(response,limit) {
  const reader = response.body?.getReader();
  if (!reader) throw Error('The provider returned an empty response.');
  const decoder = new TextDecoder();
  const parts = [];
  let bytes = 0;
  try {
    for (;;) {
      const {done,value} = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > limit) { await reader.cancel(); throw Error('The provider response is too large.'); }
      parts.push(decoder.decode(value,{stream:true}));
    }
  } finally { reader.releaseLock(); }
  parts.push(decoder.decode());
  try { return JSON.parse(parts.join('')); } catch { throw Error('Invalid Xtream API response. Check the provider address and port.'); }
}

// Xtream returns one JSON array, even for very large libraries. Split only at
// outer-array separators so strings, escaped quotes and nested metadata stay intact.
async function readCatalog(response, visit, onChunk) {
  const reader = response.body?.getReader();
  if (!reader) throw Error('The provider returned an empty catalog.');
  const decoder = new TextDecoder();
  let started = false, finished = false, quoted = false, escaped = false;
  let depth = 0, count = 0, bytes = 0, length = 0;
  let parts = [];
  const invalid = () => Error('Invalid or incomplete provider catalog. Use Refresh to retry.');
  function append(part) {
    length += part.length;
    if (length > 128*1024) throw Error('An individual provider listing is too large.');
    if (part) parts.push(part);
  }
  function consume(text) {
    let start = 0;
    for (let i=0; i<text.length; i++) {
      const ch = text[i];
      if (!started || finished) {
        if (!started && ch === '[') started = true;
        else if (![' ', '\n', '\r', '\t'].includes(ch)) throw invalid();
        start = i+1;
      } else if (quoted) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') quoted = false;
      } else if (ch === '"') quoted = true;
      else if (ch === '{' || ch === '[') depth++;
      else if (depth === 0 && (ch === ',' || ch === ']')) {
        append(text.slice(start,i));
        const raw = parts.join('');
        if (ch !== ']' || count || raw.trim()) {
          let row;
          try { row = JSON.parse(raw); } catch { throw invalid(); }
          if (++count > 100000) throw Error('This catalog exceeds 100,000 entries.');
          visit(row);
        }
        finished = ch === ']';
        parts = []; length = 0; start = i+1;
      } else if (ch === '}' || ch === ']') {
        depth--;
        if (depth < 0) throw invalid();
      }
    }
    if (started && !finished) append(text.slice(start));
  }
  try {
    for (;;) {
      const {done,value} = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 128*1024*1024) throw Error('This catalog exceeds 128 MiB.');
      consume(decoder.decode(value,{stream:true}));
      onChunk();
    }
    consume(decoder.decode());
    if (!finished) throw invalid();
  } catch (error) {
    await reader.cancel().catch(()=>{});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

function extension(value, fallback) {
  const ext = String(value || fallback).toLowerCase();
  return /^[a-z0-9]{1,8}$/.test(ext) ? ext : fallback;
}

class Provider {
  constructor(server, username, password, relay) {
    this.server = normalizeServer(server);
    this.relay = relay;
    this.base = relay || this.server;
    this.username = username.trim();
    this.password = password;
    if (![this.username,password].every(v => typeof v === 'string' && v.length && v.length <= 256 && v !== '.' && v !== '..' && !/[\x00-\x1f\x7f]/.test(v))) {
      throw Error('Enter a valid username and password.');
    }
    this.controller = new AbortController();
  }
  cancelCatalog() { this.catalogRequest?.abort(); }
  disconnect() { this.cancelCatalog(); this.controller.abort(); this.password = ''; this.username = ''; }
  async api(action, parameters = {}, {signal=this.controller.signal, read} = {}) {
    const endpoint = new URL(this.base + '/player_api.php');
    endpoint.search = new URLSearchParams({ username: this.username, password: this.password, ...parameters });
    if (action) endpoint.searchParams.set('action', action);
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (this.controller.signal.aborted || signal.aborted) throw Error('Disconnected.');
    signal.addEventListener('abort', abort, { once: true });
    let timer;
    const resetTimeout = () => { clearTimeout(timer); timer = setTimeout(abort,30000); };
    resetTimeout();
    try {
      const response = await fetch(endpoint, { signal: controller.signal, cache: 'no-store', credentials: 'omit', redirect:'error', referrerPolicy: 'no-referrer' });
      if ([401,403].includes(response.status)) throw Error('Access denied. Check your username, password and subscription.');
      if (!response.ok) throw Error('The server returned HTTP ' + response.status + '. Check its address and try again.');
      if (read) return await read(response,resetTimeout);
      return await readJson(response,action ? 8*1024*1024 : 65536);
    } catch (error) {
      if (controller.signal.aborted) throw Error(signal.aborted ? 'Disconnected.' : 'The server timed out. Try again.');
      if (error instanceof TypeError) {
        if (endpoint.protocol === 'http:' && window.isSecureContext) {
          throw Error('HTTP connection failed. Browsers can block HTTP providers from HTTPS or local-file pages. Use an HTTPS provider address if available, and check browser access (CORS).');
        }
        throw Error('Could not reach the provider. Check its final API address and whether it allows browser requests (CORS).');
      }
      throw error;
    } finally { clearTimeout(timer); signal.removeEventListener('abort', abort); }
  }
  async authenticate() {
    const account = (await this.api())?.user_info;
    if (!account || String(account.auth) !== '1') throw Error('Login failed. Check the server address, username and password.');
    if (account.status && String(account.status).toLowerCase() !== 'active') throw Error('This subscription is inactive.');
    const expiry = Number(account.exp_date);
    if (expiry > 0 && expiry * 1000 <= Date.now()) throw Error('This subscription has expired.');
    this.formats = Array.isArray(account.allowed_output_formats) ? account.allowed_output_formats.slice(0,16).map(s => label(s).toLowerCase()) : [];
  }
  async catalog(kind, onProgress) {
    this.cancelCatalog();
    const request = this.catalogRequest = new AbortController();
    const signal = request.signal, section = sections[kind];
    const items = [], server = this.server;
    try {
      const groups = await this.api(section.groups,{}, {signal}).catch(()=>[]);
      const names = new Map((Array.isArray(groups) ? groups.slice(0,5000) : []).filter(g=>validId(g?.category_id)).map(g=>[String(g.category_id),label(g.category_name)]));
      function add(row) {
        const id = kind === 'series' ? row?.series_id : row?.stream_id;
        if (!validId(id)) return;
        const ids = Array.isArray(row.category_ids) ? row.category_ids.slice(0,16) : [row.category_id];
        items.push({kind,id:String(id),name:label(row.name || row.title) || 'Untitled',
          categories:[...new Set(ids.filter(validId).map(key=>names.get(String(key)) || 'Category '+key))],
          image:poster(row.stream_icon || row.cover,server),ext:extension(row.container_extension,'mp4')});
      }
      let lastUpdate = 0;
      await this.api(section.items,{}, {signal,read:(response,resetTimeout)=>readCatalog(response,add,()=>{
        resetTimeout();
        if (onProgress && Date.now()-lastUpdate >= 400) { lastUpdate = Date.now(); onProgress(items.length); }
      })});
      return items;
    } finally { if (this.catalogRequest === request) this.catalogRequest = null; }
  }
  async episodes(seriesId) {
    const details = await this.api('get_series_info', { series_id: seriesId });
    const result = new Map();
    let count = 0;
    for (const [season, entries] of Object.entries(details?.episodes || {})) {
      for (const episode of Array.isArray(entries) ? entries : [entries]) {
        if (!validId(episode?.id) || !validId(episode.season ?? season)) continue;
        if (++count > 2000) throw Error('Too many episodes in the provider response.');
        const key = String(episode.season ?? season);
        if (!result.has(key)) result.set(key, []);
        result.get(key).push({ kind:'series', id:String(episode.id), number:Number(episode.episode_num) || 0,
          name:label(episode.title) || 'Episode ' + (Number(episode.episode_num) || episode.id), ext:extension(episode.container_extension || episode.info?.container_extension,'mp4') });
      }
    }
    for (const episodes of result.values()) episodes.sort((a,b) => a.number-b.number);
    return result;
  }
  stream(item) {
    if (item.kind === 'live' && this.formats.length && !this.formats.includes('m3u8') && !this.formats.includes('hls')) {
      throw Error('The provider does not list HLS for this account. Ask it to enable M3U8 output for browser playback.');
    }
    return this.base + '/' + item.kind + '/' + [this.username, this.password, item.id].map(encodeURIComponent).join('/') + '.' +
      (item.kind === 'live' ? 'm3u8' : item.ext);
  }
}
