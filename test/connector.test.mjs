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
