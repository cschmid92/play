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

function extension(value, fallback) {
  const ext = String(value || fallback).toLowerCase();
  return /^[a-z0-9]{1,8}$/.test(ext) ? ext : fallback;
}

class Provider {
  constructor(server, username, password, relay) {
    this.server = normalizeServer(server);
    this.base = relay || this.server;
    this.username = username.trim();
    this.password = password;
    if (![this.username,password].every(v => typeof v === 'string' && v.length && v.length <= 256 && v !== '.' && v !== '..' && !/[\x00-\x1f\x7f]/.test(v))) {
      throw Error('Enter a valid username and password.');
    }
    this.controller = new AbortController();
  }
  disconnect() { this.controller.abort(); this.password = ''; this.username = ''; }
  async api(action, parameters = {}) {
    const endpoint = new URL(this.base + '/player_api.php');
    endpoint.search = new URLSearchParams({ username: this.username, password: this.password, ...parameters });
    if (action) endpoint.searchParams.set('action', action);
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (this.controller.signal.aborted) throw Error('Disconnected.');
    this.controller.signal.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(abort, 30000);
    try {
      const response = await fetch(endpoint, { signal: controller.signal, cache: 'no-store', credentials: 'omit', redirect:'error', referrerPolicy: 'no-referrer' });
      if ([401,403].includes(response.status)) throw Error('Access denied. Check your username, password and subscription.');
      if (!response.ok) throw Error('The server returned HTTP ' + response.status + '. Check its address and try again.');
      return await readJson(response,action ? 24*1024*1024 : 65536);
    } catch (error) {
      if (controller.signal.aborted) throw Error(this.controller.signal.aborted ? 'Disconnected.' : 'The server timed out. Try again.');
      if (error instanceof TypeError) {
        if (endpoint.protocol === 'http:' && window.isSecureContext) {
          throw Error('HTTP connection failed. Browsers can block HTTP providers from HTTPS or local-file pages. Use an HTTPS provider address if available, and check browser access (CORS).');
        }
        throw Error('Could not reach the provider. Check its final API address and whether it allows browser requests (CORS).');
      }
      throw error;
    } finally { clearTimeout(timer); this.controller.signal.removeEventListener('abort', abort); }
  }
  async authenticate() {
    const account = (await this.api())?.user_info;
    if (!account || String(account.auth) !== '1') throw Error('Login failed. Check the server address, username and password.');
    if (account.status && String(account.status).toLowerCase() !== 'active') throw Error('This subscription is inactive.');
    const expiry = Number(account.exp_date);
    if (expiry > 0 && expiry * 1000 <= Date.now()) throw Error('This subscription has expired.');
    this.formats = Array.isArray(account.allowed_output_formats) ? account.allowed_output_formats.slice(0,16).map(s => label(s).toLowerCase()) : [];
  }
  async catalog(kind) {
    const section = sections[kind];
    const [rows, groups] = await Promise.all([this.api(section.items), this.api(section.groups).catch(() => [])]);
    if (!Array.isArray(rows) || rows.length > 60000) throw Error('The server could not return this library. Use Refresh to try again.');
    const names = new Map((Array.isArray(groups) ? groups.slice(0,5000) : []).filter(g=>validId(g?.category_id)).map(g => [String(g.category_id), label(g.category_name)]));
    return rows.filter(r => validId(kind === 'series' ? r?.series_id : r?.stream_id)).map(r => {
      const group = validId(r.category_id) ? String(r.category_id) : '';
      const groups = (Array.isArray(r.category_ids) ? r.category_ids.slice(0,16).filter(validId).map(String) : [group]).filter(Boolean);
      return { kind, id: String(kind === 'series' ? r.series_id : r.stream_id), name: label(r.name || r.title) || 'Untitled',
        categories: [...new Set(groups.map(id => names.get(id) || 'Category ' + id))], image: poster(r.stream_icon || r.cover,this.server),
        ext: extension(r.container_extension, 'mp4') };
    });
  }
  async episodes(seriesId) {
    const details = await this.api('get_series_info', { series_id: seriesId });
    const result = new Map();
    let count = 0;
    for (const [season, entries] of Object.entries(details?.episodes || {})) {
      for (const episode of Array.isArray(entries) ? entries : [entries]) {
        if (!validId(episode?.id) || !validId(episode.season ?? season)) continue;
        if (++count > 5000) throw Error('Too many episodes in the provider response.');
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

