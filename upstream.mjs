import https from 'node:https';
import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export function problem(status, message) {
  return Object.assign(new Error(message), { status });
}

const excluded = new BlockList();
for (const range of ['0.0.0.0/8','10.0.0.0/8','100.64.0.0/10','127.0.0.0/8','169.254.0.0/16',
  '172.16.0.0/12','192.0.0.0/24','192.0.2.0/24','192.88.99.0/24','192.168.0.0/16',
  '198.18.0.0/15','198.51.100.0/24','203.0.113.0/24','224.0.0.0/3']) {
  const [network, prefix] = range.split('/');
  excluded.addSubnet(network, Number(prefix));
}
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
excluded.addSubnet('2001::', 23, 'ipv6');
excluded.addSubnet('2001:db8::', 32, 'ipv6');
excluded.addSubnet('2002::', 16, 'ipv6');
excluded.addSubnet('3fff::', 20, 'ipv6');

export function publicAddress(ip) {
  if (isIP(ip) === 4) return !excluded.check(ip);
  return isIP(ip) === 6 && globalV6.check(ip, 'ipv6') && !excluded.check(ip, 'ipv6');
}

export function providerBase(value) {
  let url;
  try { url = new URL(value); } catch { throw problem(400, 'Enter a valid provider HTTPS URL.'); }
  const host = url.hostname.replace(/^\[|\]$/g,'');
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
      value.length > 512 || (isIP(host) && !publicAddress(host)) || /(^|\.)localhost\.?$/i.test(host)) {
    throw problem(400, 'Use a public HTTPS provider address without embedded credentials.');
  }
  return url.href.replace(/\/(player_api|get)\.php\/?$/i,'').replace(/\/+$/, '');
}

function checkTarget(url, session) {
  if (url.protocol !== 'https:' || !session.origins.has(url.origin) || url.username || url.password || url.href.length > 4096) {
    throw problem(502, 'The provider requested an unapproved media origin.');
  }
  return url;
}

// Validate the address actually used for TLS. A second DNS lookup would undo this check.
async function request(url, signal, headers) {
  const host = url.hostname.replace(/^\[|\]$/g,'');
  const addresses = await lookup(host, { all:true, verbatim:false });
  if (!addresses.length || addresses.some(item => !publicAddress(item.address))) {
    throw problem(502, 'The server address is outside the permitted network.');
  }
  const target = addresses[0];
  return new Promise((resolve,reject) => {
    const req = https.get(url, {
      agent:false, signal, headers, rejectUnauthorized:true, minVersion:'TLSv1.2',
      family:target.family, lookup:(_name, _options, done) => done(null,target.address,target.family)
    }, res => {
      req.setTimeout(20000, () => res.destroy());
      resolve(res);
    });
    req.setTimeout(15000, () => req.destroy());
    req.on('error',reject);
  });
}

export async function upstream(session, url, { signal, api = false, range, transport = request } = {}) {
  const headers = { 'accept-encoding':'identity' };
  if (range) {
    if (!/^bytes=(?:\d{1,16}-\d{0,16}|-\d{1,16})$/.test(range)) throw problem(416,'Invalid media range.');
    headers.range = range;
  }
  for (let hop=0; hop<5; hop++) {
    checkTarget(url,session);
    const res = await transport(url,signal,headers);
    const status = res.statusCode;
    if ([301,302,303,307,308].includes(status)) {
      res.destroy();
      if (api || !res.headers.location) throw problem(502,'Use the final HTTPS address for your provider API.');
      url = new URL(res.headers.location,url);
      continue;
    }
    if (![200,206].includes(status) || (api && status !== 200) ||
        (res.headers['content-encoding'] && res.headers['content-encoding'] !== 'identity')) {
      res.destroy();
      if (status === 401 || status === 403) throw problem(403,'Provider access denied.');
      throw problem(status === 416 ? 416 : 502,'The provider did not return usable data.');
    }
    return { res, url };
  }
  throw problem(502,'The stream redirected too many times.');
}

export async function bounded(stream, limit) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of stream) {
    bytes += chunk.length;
    if (bytes > limit) throw problem(502,'Provider response exceeds the size limit.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export function mediaLink(session, url, purpose='media') {
  checkTarget(url,session);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm',session.key,iv);
  cipher.setAAD(Buffer.from(purpose));
  const data = Buffer.concat([cipher.update(url.href,'utf8'),cipher.final()]);
  return '/' + purpose + '/' + Buffer.concat([iv,cipher.getAuthTag(),data]).toString('base64url');
}

export function openLink(session, token, purpose) {
  try {
    const bytes = Buffer.from(token,'base64url');
    const decipher = createDecipheriv('aes-256-gcm',session.key,bytes.subarray(0,12));
    decipher.setAAD(Buffer.from(purpose));
    decipher.setAuthTag(bytes.subarray(12,28));
    return checkTarget(new URL(Buffer.concat([decipher.update(bytes.subarray(28)),decipher.final()]).toString()),session);
  } catch { throw problem(403,'Invalid or expired playback link.'); }
}

export function rewriteManifest(text, base, session) {
  const lines = text.trim().split(/\r?\n/);
  if (lines[0] !== '#EXTM3U' || lines.length > 24000) throw problem(502,'Invalid HLS playlist.');
  let links = 0;
  const resource = value => {
    if (++links > 12000 || !value || value.includes('{$')) throw problem(502,'Unsupported playlist reference.');
    return mediaLink(session,new URL(value,base));
  };
  const allowed = /^#(?:EXTM3U|EXTINF|EXT-X-(?:VERSION|TARGETDURATION|MEDIA-SEQUENCE|DISCONTINUITY(?:-SEQUENCE)?|ENDLIST|PLAYLIST-TYPE|INDEPENDENT-SEGMENTS|START|STREAM-INF|I-FRAME-STREAM-INF|MEDIA|MAP|BYTERANGE|KEY|SESSION-KEY|PROGRAM-DATE-TIME|GAP|PART|PART-INF|SERVER-CONTROL|PRELOAD-HINT|RENDITION-REPORT|SKIP))(?::|$)/;
  return lines.map(raw => {
    const line = raw.trim();
    if (line.length > 8192 || /[\x00-\x1f]/.test(line)) throw problem(502,'Invalid playlist line.');
    if (!line) return '';
    if (!line.startsWith('#')) return resource(line);
    if (!allowed.test(line)) return '';
    if (/^#EXT-X-(?:KEY|SESSION-KEY):/.test(line) && !/(?:^|[:,])METHOD=(?:NONE|AES-128)(?:,|$)/.test(line)) {
      throw problem(502,'Unsupported HLS encryption.');
    }
    const rewritten = line.replace(/([,:])URI="([^"]+)"/g,(_,sep,value) => sep+'URI="'+resource(value)+'"');
    if (/\bURI\s*=/i.test(rewritten.replace(/URI="\/media\/[A-Za-z0-9_-]+"/g,''))) throw problem(502,'Unsupported playlist URL.');
    return rewritten;
  }).join('\n');
}
