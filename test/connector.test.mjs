import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { createHandler } from '../server.mjs';
import { publicAddress } from '../provider-fetch.mjs';

test('connector serves the player and limits provider responses and redirects', async () => {
  let content = 'media';
  const fetcher = async url => {
    if (url.pathname.endsWith('player_api.php')) return Response.redirect('http://cdn.example/login');
    if (url.hostname === 'provider.example') return Response.redirect('http://cdn.example/media');
    return new Response(content,{headers:{'content-type':content==='media'?'application/octet-stream':'text/html'}});
  };
  const server=http.createServer(createHandler({server:'http://provider.example',fetcher}));
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  const base='http://127.0.0.1:'+server.address().port;
  try {
    assert.equal((await fetch(base+'/vendor/av/avplayer.js',{method:'HEAD'})).status,200);
    assert.equal((await fetch(base+'/upstream/player_api.php?username=u&password=p')).status,502);
    const stream=base+'/upstream/movie/u/p/12.mkv';
    assert.equal(await (await fetch(stream)).text(),'media');
    content='<html>';
    assert.equal((await fetch(stream)).status,415);
    for(const ip of ['127.0.0.1','169.254.169.254','10.0.0.1','::1','::ffff:127.0.0.1']) assert.equal(publicAddress(ip),false);
  } finally { server.closeAllConnections();server.close(); }
});

test('protected player confines browser requests and checks each strict CDN hop', async t => {
  let target = 'https://unexpected.example/movie';
  const calls = [];
  const fetcher = async url => {
    calls.push(url.hostname);
    if (url.pathname === '/logo') return new Response('art',{headers:{'content-type':'image/png'}});
    if (url.pathname === '/big') return new Response(new Uint8Array(5*1024*1024+1),{headers:{'content-type':'image/jpeg'}});
    if (url.hostname === 'provider.example') return Response.redirect('https://cdn.example/start');
    if (url.pathname === '/start') return Response.redirect(target);
    return new Response('video');
  };
  const server = http.createServer(createHandler({server:'https://provider.example',
    mediaOrigins:['https://cdn.example'],strictMedia:true,fetcher}));
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  t.after(()=>{ server.closeAllConnections(); server.close(); });
  const base = 'http://127.0.0.1:'+server.address().port;
  const policy = (await fetch(base)).headers.get('content-security-policy');
  for (const rule of ["connect-src 'self' blob:;", "media-src 'self' blob:;", "img-src 'self' blob:;"])
    assert.ok(policy.includes(rule));
  const movie = base+'/upstream/movie/u/p/12.mp4';
  assert.equal((await fetch(movie)).status,502);
  assert.deepEqual(calls,['provider.example','cdn.example']);
  target = 'https://cdn.example/movie';
  assert.equal(await (await fetch(movie)).text(),'video');
  const image = base+'/relay-image?src=https://';
  assert.equal(await (await fetch(image+'provider.example/logo')).text(),'art');
  assert.equal((await fetch(image+'unexpected.example/logo')).status,502);
  assert.equal((await (await fetch(image+'provider.example/big')).arrayBuffer()).byteLength,5*1024*1024+1);
  assert.equal((await fetch(image+'provider.example/redirect')).status,502);
  assert.ok(!calls.includes('unexpected.example'));
});
