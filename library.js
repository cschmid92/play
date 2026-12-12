'use strict';

const sections = {
  live: { label: 'Live TV', items: 'get_live_streams', groups: 'get_live_categories' },
  movie: { label: 'Movies', items: 'get_vod_streams', groups: 'get_vod_categories' },
  series: { label: 'Series', items: 'get_series', groups: 'get_series_categories' }
};

function normalizeServer(value) {
  let url;
  try { url = new URL(value.trim()); } catch { throw Error('Enter the full HTTPS server address.'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw Error('Use a public HTTPS server address without embedded credentials.');
  }
  return url.href.replace(/\/(player_api|get)\.php\/?$/i,'').replace(/\/+$/,'');
}

function extension(value, fallback) {
  const ext = String(value || fallback).toLowerCase();
  return /^[a-z0-9]{1,8}$/.test(ext) ? ext : fallback;
}

class Provider {
  constructor(server) {
    this.server = normalizeServer(server);
    this.controller = new AbortController();
  }
  disconnect() {
    this.controller.abort();
    return fetch('/session',{method:'DELETE',headers:{'X-Aerial':'1'},keepalive:true}).catch(()=>{});
  }
  async request(path, options={}) {
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (this.controller.signal.aborted) throw Error('Disconnected.');
    this.controller.signal.addEventListener('abort', abort, {once:true});
    const timer = setTimeout(abort,35000);
    try {
      const response = await fetch(path,{...options,signal:controller.signal,cache:'no-store',redirect:'error',credentials:'same-origin'});
      const result = await response.json();
      if (!response.ok) throw Error(result.error || 'Connector request failed.');
      return result;
    } catch (e) {
      if (controller.signal.aborted) throw Error('Connection interrupted or timed out.');
      if (e instanceof TypeError || e instanceof SyntaxError) throw Error('Could not contact the Aerial connector.');
      throw e;
    } finally { clearTimeout(timer); this.controller.signal.removeEventListener('abort',abort); }
  }
  api(action,parameters={}) {
    return this.request('/catalog?'+new URLSearchParams({action,...parameters}));
  }
  async authenticate(user,password) {
    const {user_info} = await this.request('/session',{method:'POST',
      headers:{'Content-Type':'application/json','X-Aerial':'1'},
      body:JSON.stringify({address:this.server,user,password})});
    this.formats = user_info.allowed_output_formats.map(s=>s.toLowerCase());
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
    return '/stream/'+item.kind+'/'+encodeURIComponent(item.id)+'.'+(item.kind === 'live' ? 'm3u8' : item.ext);
  }
}

