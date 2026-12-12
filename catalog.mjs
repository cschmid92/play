import { upstream, problem, mediaLink, bounded } from './upstream.mjs';

const actions = new Set(['get_live_streams','get_live_categories','get_vod_streams','get_vod_categories',
  'get_series','get_series_categories','get_series_info']);
const idPattern = /^[A-Za-z0-9_-]{1,64}$/;
const validId = value => (typeof value === 'number' || typeof value === 'string') && idPattern.test(value);
const label = text => typeof text === 'string' ? text.slice(0,240).replace(/[\x00-\x1f\u202a-\u202e\u2066-\u2069]/g,'') : '';
const cleanExt = value => typeof value === 'string' && /^[a-z0-9]{1,8}$/i.test(value) ? value.toLowerCase() : 'mp4';

function poster(session,value) {
  if (typeof value !== 'string' || !value || value.length > 1500) return '';
  try { return mediaLink(session,new URL(value,session.server+'/'),'art'); } catch { return ''; }
}

export function sanitize(session, action, data) {
  if (!action) {
    const info = data?.user_info;
    if (!(info?.auth === 1 || info?.auth === '1' || info?.auth === true)) throw problem(403,'Check your username, password and provider address.');
    if ((info.status && String(info.status).toLowerCase() !== 'active') ||
        (Number(info.exp_date)>0 && Number(info.exp_date)*1000 <= Date.now())) throw problem(403,'Your subscription is inactive or expired.');
    const formats = Array.isArray(info.allowed_output_formats) ? info.allowed_output_formats.slice(0,10).map(label) : [];
    return {user_info:{auth:1,allowed_output_formats:formats}};
  }
  if (action === 'get_series_info') {
    const episodes = Object.create(null);
    let count = 0;
    for (const [key,season] of Object.entries(data?.episodes || {})) {
      for (const e of Array.isArray(season) ? season : [season]) {
        if (!validId(e?.id)) continue;
        if (++count>5000) throw problem(502,'Too many episodes.');
        const number = String(e.season ?? key);
        if (!validId(number)) continue;
        (episodes[number] ??= []).push({id:e.id,season:number,episode_num:Number(e.episode_num)||0,
          title:label(e.title),container_extension:cleanExt(e.container_extension || e.info?.container_extension)});
      }
    }
    return {episodes};
  }
  if (!Array.isArray(data) || data.length > 60000) throw problem(502,'Invalid or oversized catalog.');
  if (action.endsWith('_categories')) {
    if (data.length > 5000) throw problem(502,'Too many categories.');
    return data.filter(g=>validId(g?.category_id)).map(g=>({category_id:g.category_id,category_name:label(g.category_name)}));
  }
  const field = action === 'get_series' ? 'series_id' : 'stream_id';
  return data.filter(item=>validId(item?.[field])).map(item=>({
    [field]:item[field], name:label(item.name || item.title),
    category_id:validId(item.category_id) ? item.category_id : '',
    category_ids:Array.isArray(item.category_ids) && item.category_ids.length ? item.category_ids.slice(0,16).filter(validId) : undefined,
    stream_icon:poster(session,item.stream_icon || item.cover),
    container_extension:cleanExt(item.container_extension)
  }));
}

export async function catalog(session,action,seriesId,signal) {
  const url = new URL(session.server+'/player_api.php');
  url.search = new URLSearchParams({username:session.user,password:session.password});
  if (action) {
    if (!actions.has(action)) throw problem(400,'Unknown provider action.');
    url.searchParams.set('action',action);
    if (action === 'get_series_info') {
      if (!validId(seriesId)) throw problem(400,'Invalid series.');
      url.searchParams.set('series_id',seriesId);
    }
  }
  const {res} = await upstream(session,url,{api:true,signal});
  const bytes = await bounded(res,action ? 24*1024*1024 : 65536);
  let data;
  try { data = JSON.parse(bytes.toString('utf8')); } catch { throw problem(502,'The provider returned invalid JSON.'); }
  return sanitize(session,action,data);
}
