import http from 'node:http';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { dirname, join, extname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomBytes } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { catalog } from './catalog.mjs';
import { upstream, bounded, providerBase, problem, rewriteManifest, openLink } from './upstream.mjs';
import { preparePlayers, playerFiles } from './players.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const files = new Set(['index.html','style.css','app.js','library.js','player.js','sw.js','brand.svg',
  'icon-192.png','icon-512.png','manifest.webmanifest','hls-LICENSE.txt',...playerFiles]);
const types = {'.html':'text/html; charset=utf-8','.css':'text/css','.js':'text/javascript','.wasm':'application/wasm',
  '.svg':'image/svg+xml','.png':'image/png','.webmanifest':'application/manifest+json','.txt':'text/plain'};
const streams = {mp4:'video/mp4',m4v:'video/mp4',mov:'video/quicktime',webm:'video/webm',mkv:'video/x-matroska',
  avi:'video/x-msvideo',ts:'video/mp2t',m4s:'video/iso.segment',flv:'video/x-flv',mpeg:'video/mpeg',mpg:'video/mpeg',aac:'audio/aac',mp3:'audio/mpeg'};
const policy = [
  "default-src 'none'", "script-src 'self' 'wasm-unsafe-eval' blob:", "style-src 'self' 'unsafe-inline'",
  "connect-src 'self' blob:", "worker-src 'self' blob:", "img-src 'self'", "media-src 'self' blob:",
  "manifest-src 'self'", "base-uri 'none'", "object-src 'none'", "frame-ancestors 'none'", "form-action 'none'"
].join('; ');
const timeToLive = 30*60*1000;
function json(res,data) {
  res.setHeader('Content-Type','application/json; charset=utf-8');
  res.end(JSON.stringify(data));
}
function credentials(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && value !== '.' && value !== '..' && !/[\x00-\x1f\x7f]/.test(value);
}
function streamURL(session,path) {
  const match = /^\/stream\/(live|movie|series)\/([A-Za-z0-9_-]{1,64})\.([a-z0-9]{1,8})$/.exec(path);
  if (!match) throw problem(404,'Invalid stream.');
  const [,kind,id,ext] = match;
  return new URL(session.server+'/'+kind+'/'+[session.user,session.password,id].map(encodeURIComponent).join('/')+'.'+ext);
}

async function sendMedia(session,path,req,res,signal) {
  const art = path.startsWith('/art/');
  const source = path.startsWith('/stream/') ? streamURL(session,path) :
    openLink(session,path.split('/')[2],art?'art':'media');
  const {res:body,url} = await upstream(session,source,{signal,range:art?undefined:req.headers.range});
  try {
    const mime = (body.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    res.setHeader('Content-Security-Policy',"sandbox; default-src 'none'");
    if (art) {
      if (!['image/jpeg','image/png','image/webp'].includes(mime)) throw problem(415,'Unsupported artwork.');
      const image = await bounded(body,1024*1024);
      res.setHeader('Content-Type',mime); res.end(image); return;
    }
    const ext = extname(source.pathname).slice(1).toLowerCase();
    if (ext === 'm3u8' || mime.includes('mpegurl') || /\.m3u8$/i.test(url.pathname)) {
      const text = (await bounded(body,2*1024*1024)).toString('utf8');
      const playlist = rewriteManifest(text,url,session);
      res.setHeader('Content-Type','application/vnd.apple.mpegurl');
      res.end(playlist); return;
    }
    if (/^(?:text\/(?:html|xml)|application\/(?:json|javascript|xml)|image\/svg)/.test(mime)) throw problem(415,'Expected a media stream.');
    const fallback = /^(audio|video)\/[a-z0-9.+-]+$/.test(mime) ? mime : 'application/octet-stream';
    res.setHeader('Content-Type',Object.hasOwn(streams,ext) ? streams[ext] : fallback);
    res.statusCode = body.statusCode;
    const range = body.headers['content-range'];
    if (range && /^bytes \d+-\d+\/(\d+|\*)$/.test(range)) res.setHeader('Content-Range',range);
    if (body.headers['accept-ranges'] === 'bytes') res.setHeader('Accept-Ranges','bytes');
    const length = body.headers['content-length'];
    if (length && /^\d+$/.test(length)) res.setHeader('Content-Length',length);
    if (req.method === 'HEAD') { res.end(); return; }
    await pipeline(body,res);
  } finally { body.destroy(); }
}

export function createHandler({server='',mediaOrigins=[],origin='http://127.0.0.1:8080',getCatalog=catalog}={}) {
  const local = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin);
  if (!local && (!server || !origin.startsWith('https://') || new URL(origin).origin !== origin)) {
    throw Error('Set AERIAL_ORIGIN to your HTTPS origin and IPTV_SERVER to the fixed HTTPS provider for remote access.');
  }
  const fixed = server ? providerBase(server) : '';
  const extras = mediaOrigins.filter(Boolean).map(s=>new URL(providerBase(s.trim())).origin);
  const sessions = new Map();
  const cookie = local ? 'aerial_session' : '__Host-aerial_session';
  const flags = '; Path=/; HttpOnly; SameSite=Strict'+(local?'':'; Secure');
  function revoke(key) {
    const session = sessions.get(key);
    if (!session) return;
    clearTimeout(session.timer);
    session.controller.abort();
    session.password = '';
    session.key.fill(0);
    sessions.delete(key);
  }
  function renew(id,session) {
    clearTimeout(session.timer);
    session.timer = setTimeout(()=>revoke(id),timeToLive).unref();
  }
  let logins = 0, catalogs = 0;
  return async function handle(req,res) {
    const controller = new AbortController();
    res.on('close',()=>controller.abort());
    res.setHeader('Content-Security-Policy',policy);
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('X-Frame-Options','DENY');
    res.setHeader('Cross-Origin-Resource-Policy','same-origin');
    res.setHeader('Cross-Origin-Opener-Policy','same-origin');
    res.setHeader('Permissions-Policy','camera=(), microphone=(), geolocation=(), payment=()');
    res.setHeader('Cache-Control','no-store');
    try {
      const landing = req.method === 'GET' && req.headers['sec-fetch-mode'] === 'navigate' && req.url === '/';
      if (req.headers.host !== new URL(origin).host || (req.headers.origin && req.headers.origin !== origin) ||
          (!landing && req.headers['sec-fetch-site'] && !['same-origin','none'].includes(req.headers['sec-fetch-site']))) {
        throw problem(403,'Open the configured app address.');
      }
      const url = new URL(req.url,origin);
      const path = url.pathname;
      const name = path === '/' ? 'index.html' : path.slice(1);
      const read = ['GET','HEAD'].includes(req.method);
      if (read && files.has(name)) {
        const file = join(root,name);
        const info = await stat(file);
        res.setHeader('Content-Type',types[extname(name)]); res.setHeader('Content-Length',info.size);
        if (req.method === 'HEAD') res.end(); else await pipeline(createReadStream(file),res);
        return;
      }
      if (read && path === '/aerial-provider.json') return json(res,{server:fixed,version:3});
      const id = (req.headers.cookie||'').split(/;\s*/).find(c=>c.startsWith(cookie+'='))?.slice(cookie.length+1);
      if (path === '/session' && ['POST','DELETE'].includes(req.method)) {
        if (req.headers.origin !== origin || req.headers['x-aerial'] !== '1') throw problem(403,'Invalid session request.');
        if (req.method === 'DELETE') {
          revoke(id); res.setHeader('Set-Cookie',cookie+'=; Max-Age=0'+flags); res.writeHead(204).end(); return;
        }
        if (logins >= 4 || sessions.size >= 32) throw problem(429,'Too many sessions. Try again later.');
        if (req.headers['content-type'] !== 'application/json') throw problem(415,'Expected login data.');
        logins++;
        try {
          const {address,user,password} = JSON.parse((await bounded(req,4096)).toString('utf8'));
          const base = providerBase(address);
          if ((fixed && base !== fixed) || !credentials(user) || !credentials(password)) throw problem(400,'Check your server address and login.');
          const session = {server:base,user,password,origins:new Set([new URL(base).origin,...extras]),
            key:randomBytes(32),controller:new AbortController(),active:0};
          const account = await getCatalog(session,'',null,AbortSignal.any([controller.signal,AbortSignal.timeout(25000)]));
          if (controller.signal.aborted) return;
          revoke(id);
          const token = randomBytes(32).toString('hex');
          sessions.set(token,session); renew(token,session);
          res.setHeader('Set-Cookie',cookie+'='+token+flags);
          return json(res,account);
        } finally { logins--; }
      }
      const session = sessions.get(id);
      if (!session) throw problem(401,'Sign in again to continue.');
      if (!read) throw problem(405,'Method unavailable.');
      if (session.active>=16) throw problem(429,'Too many simultaneous requests.');
      renew(id,session); session.active++;
      try {
        const signal = AbortSignal.any([session.controller.signal,controller.signal]);
        if (path === '/catalog' && url.searchParams.get('action')) {
          if (catalogs >= 6) throw problem(429,'The catalog is busy. Try again shortly.');
          catalogs++;
          try {
            const data = await getCatalog(session,url.searchParams.get('action'),url.searchParams.get('series_id'),
              AbortSignal.any([signal,AbortSignal.timeout(30000)]));
            return json(res,data);
          } finally { catalogs--; }
        }
        if (/^\/(media|art|stream)\//.test(path)) {
          await sendMedia(session,path,req,res,signal); return;
        }
        throw problem(404,'Unknown route.');
      } finally { session.active--; }
    } catch (error) {
      if (res.destroyed) return;
      if (res.headersSent) { res.destroy(); return; }
      res.statusCode = error.status || 502;
      json(res,{error:error.status ? error.message : 'Could not read the provider response. Check its address, certificate and connection.'});
    }
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT || 8080);
  const origin = process.env.AERIAL_ORIGIN || 'http://127.0.0.1:'+port;
  const handler = createHandler({origin,server:process.env.IPTV_SERVER,mediaOrigins:(process.env.IPTV_MEDIA_ORIGINS||'').split(',')});
  console.log('Checking player files. The first launch downloads the decoders.');
  await preparePlayers();
  const app = http.createServer({requestTimeout:30000,headersTimeout:10000},handler);
  app.maxConnections = 64;
  app.listen(port,'127.0.0.1',()=>console.log('Open '+origin));
}

