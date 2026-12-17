import http from 'node:http';
import { createReadStream, existsSync } from 'node:fs';
import { fetchProvider } from './provider-fetch.mjs';
import { stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const relayPolicy = "default-src 'none'; script-src 'self' blob: 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' blob:; connect-src 'self' blob:; media-src 'self' blob:; worker-src 'self' blob:; manifest-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const key = randomBytes(32);
const project = dirname(fileURLToPath(import.meta.url));
const root = existsSync(join(project, 'dist', 'index.html')) ? join(project, 'dist') : project;
const publicFiles = new Map(Object.entries({
  'index.html':'text/html; charset=utf-8', 'style.css':'text/css', 'app.js':'text/javascript',
  'player.js':'text/javascript', 'library.js':'text/javascript', 'sw.js':'text/javascript',
  'brand.svg':'image/svg+xml', 'icon-192.png':'image/png', 'icon-512.png':'image/png',
  'manifest.webmanifest':'application/manifest+json', 'hls.min.js':'text/javascript', 'hls-LICENSE.txt':'text/plain'
}));
function stop(status, message) { return Object.assign(new Error(message), { status }); }

function seal(url) {
  const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm',key,iv);
  const payload = Buffer.from(JSON.stringify([url,Date.now()+24*3600*1000]));
  const encrypted = Buffer.concat([cipher.update(payload),cipher.final()]);
  return '/relay-media/' + Buffer.concat([iv,cipher.getAuthTag(),encrypted]).toString('base64url');
}
function unseal(value) {
  try {
    const buffer = Buffer.from(value,'base64url');
    const decipher = createDecipheriv('aes-256-gcm',key,buffer.subarray(0,12));
    decipher.setAuthTag(buffer.subarray(12,28));
    const [url,expires] = JSON.parse(Buffer.concat([decipher.update(buffer.subarray(28)),decipher.final()]).toString());
    if (Date.now() >= expires) throw Error();
    return new URL(url);
  } catch { throw stop(403,'This stream link has expired. Reopen the title.'); }
}
function checked(url, allowed) {
  if (!allowed.has(url.origin) || url.username || url.password) throw stop(502,'The provider redirected to an unconfigured media origin.');
  return url;
}
async function boundedBytes(body, limit) {
  const reader = body.getReader(), chunks = []; let bytes = 0;
  try {
    while (true) {
      const {done,value} = await reader.read(); if (done) break;
      bytes += value.length;
      if (bytes > limit) { await reader.cancel(); throw stop(502,'Provider resource is too large.'); }
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  } finally { reader.releaseLock(); }
}
export function rewriteManifest(text, base, allowed) {
  const resource = value => {
    if (/^data:/i.test(value)) throw stop(502,'Invalid playlist resource.');
    return seal(checked(new URL(value,base),allowed).href);
  };
  return text.split(/\r?\n/).map(line => {
    if (!line.trim()) return line;
    if (line.startsWith('#')) return line.replace(/\bURI="([^"]+)"/g,(_,uri) => 'URI="'+resource(uri)+'"');
    return resource(line.trim());
  }).join('\n');
}
export function createHandler({server='', mediaOrigins=[], strictMedia=false, fetcher=fetchProvider, directory=root, origin=''}={}) {
  const hostOverride = origin ? new URL(origin).host : '';
  const base = server ? new URL(server) : null;
  if (base && (!['http:','https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash)) throw Error('IPTV_SERVER must be an HTTP(S) server base URL.');
  const basePath = base?.pathname.replace(/\/(player_api|get)\.php\/?$/i,'').replace(/\/+$/,'') || '';
  const serverUrl = base ? base.origin + basePath : '';
  const allowed = new Set([base?.origin,...mediaOrigins.filter(Boolean).map(o => new URL(o.trim()).origin)]);
  return async function handle(req,res) {
    res.setHeader('Referrer-Policy','no-referrer'); res.setHeader('X-Content-Type-Options','nosniff'); res.setHeader('Cache-Control','no-store');
    const aborter = new AbortController();
    res.on('close',() => aborter.abort());
    try {
      let host;
      try { host = new URL('http://'+req.headers.host).hostname.replace(/^\[|\]$/g,''); } catch { throw stop(403,'Invalid host.'); }
      if (hostOverride ? req.headers.host !== hostOverride : !['localhost','127.0.0.1','::1',req.socket.localAddress].includes(host)) throw stop(403,'Invalid player host.');
      if (!['GET','HEAD'].includes(req.method)) throw stop(405,'Method unavailable.');
      const incoming = new URL(req.url,'http://localhost');
      if (base) res.setHeader('Content-Security-Policy',relayPolicy);
      const artwork = incoming.pathname === '/relay-image';
      if (incoming.pathname === '/aerial-provider.json') {
        res.setHeader('Content-Type','application/json'); res.end(JSON.stringify({ server:serverUrl })); return;
      }
      if (!artwork && !incoming.pathname.startsWith('/upstream/') && !incoming.pathname.startsWith('/relay-media/')) {
        const name = incoming.pathname === '/' ? 'index.html' : incoming.pathname.slice(1);
        const vendorScript = /^vendor\/av\/(?:avplayer|\d+\.avplayer|[a-z0-9]+\.codec)\.js$/.test(name);
        if (!publicFiles.has(name) && !vendorScript) throw stop(404,'File unavailable.');
        const file = join(directory,name), info = await stat(file);
        res.setHeader('Content-Type',vendorScript ? 'text/javascript' : publicFiles.get(name)); res.setHeader('Content-Length',info.size);
        if (req.method === 'HEAD') res.end(); else await pipeline(createReadStream(file),res); return;
      }
      if (!base) throw stop(404,'Configure IPTV_SERVER to enable the connector.');
      res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
      if (req.headers['sec-fetch-site'] === 'cross-site' || !(artwork ? ['image',undefined] : ['empty','video','audio',undefined]).includes(req.headers['sec-fetch-dest'])) throw stop(403,'Open media from the player.');
      let url;
      if (artwork) {
        const source = incoming.searchParams.get('src') || '';
        if (!source) throw stop(400,'Invalid image.');
        url = checked(new URL(source),new Set([base.origin]));
      } else if (incoming.pathname.startsWith('/relay-media/')) url = unseal(incoming.pathname.slice('/relay-media/'.length));
      else {
        const route = incoming.pathname.slice('/upstream'.length);
        const api = route === '/player_api.php';
        if (!api && !/^\/(live|movie|series)\/[^/]+\/[^/]+\/[\w-]+\.[a-z0-9]{1,8}$/i.test(route)) throw stop(404,'Unknown provider route.');
        if (api && (!incoming.searchParams.has('username') || !incoming.searchParams.has('password'))) throw stop(400,'Provider login required.');
        url = new URL(serverUrl + route + incoming.search);
      }
      const headers = {};
      if (req.headers.range) headers.Range = req.headers.range;
      const apiRequest = incoming.pathname === '/upstream/player_api.php';
      const originalManifest = /\.m3u8$/i.test(url.pathname);
      let upstream;
      for (let attempt=0; attempt<6; attempt++) {
        const timer = setTimeout(() => aborter.abort(),30000);
        try { upstream = await fetcher(url,{method:req.method,headers,redirect:'manual',signal:aborter.signal},base.origin); }
        finally { clearTimeout(timer); }
        if (![301,302,303,307,308].includes(upstream.status)) break;
        await upstream.body?.cancel(); const location = upstream.headers.get('location');
        if (apiRequest || artwork || !location || attempt === 5) throw stop(502,'Provider redirect failed.');
        const next = new URL(location,url);
        if (!['http:','https:'].includes(next.protocol) || next.username || next.password || (url.protocol === 'https:' && next.protocol !== 'https:')) throw stop(502,'Invalid media redirect.');
        // Dynamic CDNs remain subject to DNS validation and address pinning on every hop.
        url = strictMedia ? checked(next,allowed) : next;
      }
      const type = upstream.headers.get('content-type') || 'application/octet-stream';
      if (artwork) {
        const mime = type.split(';')[0].trim().toLowerCase();
        if (!upstream.ok || !/^image\/(png|jpeg|webp|gif|avif|bmp|x-icon)$/.test(mime)) {
          await upstream.body?.cancel(); throw stop(415,'Expected a raster image.');
        }
        res.setHeader('Content-Type',mime);
        if (req.method === 'HEAD' || !upstream.body) res.end();
        else await pipeline(Readable.fromWeb(upstream.body),res);
        return;
      }
      const manifest = upstream.ok && (originalManifest || /mpegurl/i.test(type) || /\.m3u8$/i.test(url.pathname));
      if (upstream.headers.get('content-encoding') && upstream.headers.get('content-encoding') !== 'identity') { await upstream.body?.cancel(); throw stop(502,'Unsupported upstream encoding.'); }
      if (!apiRequest && /text\/html|javascript|image\/svg|application\/xhtml/i.test(type)) { await upstream.body?.cancel(); throw stop(415,'Expected media.'); }
      res.statusCode = upstream.status;
      res.setHeader('Content-Type',apiRequest ? 'application/json' : manifest ? 'application/vnd.apple.mpegurl' : /^(?:audio|video)\/[a-z0-9.+-]+$/i.test(type) ? type : 'application/octet-stream');
      for (const name of ['accept-ranges','content-range']) {
        if (upstream.headers.has(name) && !manifest) res.setHeader(name,upstream.headers.get(name));
      }
      if (!manifest && !upstream.headers.has('content-encoding') && upstream.headers.has('content-length')) res.setHeader('Content-Length',upstream.headers.get('content-length'));
      if (req.method === 'HEAD' || !upstream.body) { res.end(); return; }
      if (manifest) { res.end(rewriteManifest((await boundedBytes(upstream.body,4*1024*1024)).toString('utf8'),url,strictMedia ? allowed : new Set([...allowed,url.origin]))); return; }
      await pipeline(Readable.fromWeb(upstream.body),res);
    } catch (error) {
      if (res.destroyed) return;
      if (res.headersSent) { res.destroy(); return; }
      res.removeHeader('Content-Length'); res.removeHeader('Content-Range');
      res.writeHead(error.status || 502,{'Content-Type':'text/plain; charset=utf-8'});
      res.end(error.status ? error.message : 'Could not reach the configured provider.');
    }
  };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const handler = createHandler({server:process.env.IPTV_SERVER,strictMedia:process.env.IPTV_STRICT_MEDIA === '1',origin:process.env.AERIAL_ORIGIN,mediaOrigins:(process.env.IPTV_MEDIA_ORIGINS || '').split(',')});
  const host = process.env.HOST || '127.0.0.1', port = Number(process.env.PORT || 8080);
  http.createServer(handler).listen(port,host,() => console.log('Aerial TV listening on http://' + host + ':' + port));
}
