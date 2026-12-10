'use strict';

const sections = {
  live: { label: 'Live TV', items: 'get_live_streams', groups: 'get_live_categories' },
  movie: { label: 'Movies', items: 'get_vod_streams', groups: 'get_vod_categories' },
  series: { label: 'Series', items: 'get_series', groups: 'get_series_categories' }
};

function normalizeServer(value) {
  let url;
  try { url = new URL(value.trim()); } catch { throw Error('Enter the full server URL, including http:// or https://.'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw Error('Enter a server URL and use the separate username and password fields.');
  }
  url.search = ''; url.hash = '';
  return url.href.replace(/\/(player_api|get)\.php\/?$/i, '').replace(/\/+$/, '');
}

function extension(value, fallback) {
  const ext = String(value || fallback).toLowerCase();
  return /^[a-z0-9]{1,8}$/.test(ext) ? ext : fallback;
}

class Provider {
  constructor(server, username, password, relay) {
    this.server = normalizeServer(server);
    this.username = username.trim();
    this.password = password;
    this.base = relay || this.server;
    this.controller = new AbortController();
  }
  disconnect() { this.controller.abort(); this.password = ''; }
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
      const response = await fetch(endpoint, { signal: controller.signal, cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer' });
      if ([401,403].includes(response.status)) throw Error('Access denied. Check your username, password and subscription.');
      if (!response.ok) throw Error('The server returned HTTP ' + response.status + '. Check its address and try again.');
      try { return await response.json(); } catch { throw Error('The server did not return an Xtream API response. Check the address and port.'); }
    } catch (error) {
      if (controller.signal.aborted) throw Error(this.controller.signal.aborted ? 'Disconnected.' : 'The server timed out. Try again.');
      if (error instanceof TypeError) throw Error('Could not reach the server. Check the address and port, or use the included connector if the provider blocks browser access.');
      throw error;
    } finally { clearTimeout(timer); this.controller.signal.removeEventListener('abort', abort); }
  }
  async authenticate() {
    const account = (await this.api())?.user_info;
    if (!account || String(account.auth) !== '1') throw Error('Login failed. Check the server address, username and password.');
    if (account.status && String(account.status).toLowerCase() !== 'active') throw Error('This subscription is ' + String(account.status).toLowerCase() + '.');
    const expiry = Number(account.exp_date);
    if (expiry > 0 && expiry * 1000 <= Date.now()) throw Error('This subscription has expired.');
    this.formats = Array.isArray(account.allowed_output_formats) ? account.allowed_output_formats.map(s => String(s).toLowerCase()) : [];
  }
  async catalog(kind) {
    const section = sections[kind];
    const [rows, groups] = await Promise.all([this.api(section.items), this.api(section.groups).catch(() => [])]);
    if (!Array.isArray(rows)) throw Error('The server could not return this library. Use Refresh to try again.');
    const names = new Map((Array.isArray(groups) ? groups : []).map(g => [String(g.category_id), String(g.category_name || '')]));
    return rows.filter(r => r && (r.stream_id != null || r.series_id != null)).map(r => {
      const group = String(r.category_id ?? '');
      const groups = (Array.isArray(r.category_ids) ? r.category_ids.map(String) : [group]).filter(Boolean);
      return { kind, id: String(kind === 'series' ? r.series_id : r.stream_id), name: String(r.name || r.title || 'Untitled'),
        categories: [...new Set(groups.map(id => names.get(id) || 'Category ' + id))], image: r.stream_icon || r.cover || '',
        ext: extension(r.container_extension, 'mp4') };
    });
  }
  async episodes(seriesId) {
    const details = await this.api('get_series_info', { series_id: seriesId });
    const result = new Map();
    for (const [season, entries] of Object.entries(details?.episodes || {})) {
      for (const episode of Array.isArray(entries) ? entries : [entries]) {
        if (episode?.id == null) continue;
        const key = String(episode.season ?? season);
        if (!result.has(key)) result.set(key, []);
        result.get(key).push({ kind:'series', id:String(episode.id), number:Number(episode.episode_num) || 0,
          name:String(episode.title || 'Episode ' + (episode.episode_num || episode.id)), ext:extension(episode.container_extension,'mp4') });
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

