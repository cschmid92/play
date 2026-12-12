import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { createHandler } from '../server.mjs';
import { sanitize } from '../catalog.mjs';
import { bounded, mediaLink, openLink, providerBase, publicAddress, rewriteManifest, upstream } from '../upstream.mjs';

function account() {
  return {server:'https://provider.invalid',origins:new Set(['https://provider.invalid']),key:randomBytes(32)};
}

test('HTTPS only and public addresses only, including mapped and reserved addresses',()=>{
  for (const ip of ['127.0.0.1','192.168.1.1','::1','::ffff:127.0.0.1','fe80::1','169.254.169.254','fd00::1','10.0.0.1','2001:db8::1']) {
    assert.equal(publicAddress(ip),false);
  }
  assert.equal(publicAddress('1.1.1.1'),true);
  for (const server of ['http://provider.invalid','https://localhost','https://[::1]','https://127.0.0.1','https://user:pw@provider.invalid']) {
    assert.throws(()=>providerBase(server));
  }
});
test('catalog normalization drops external artwork and unsolicited fields',()=>{
  const data = sanitize(account(),'get_vod_streams',[{name:'A',stream_id:9,stream_icon:'https://other.invalid/art',token:'secret'},{stream_id:'../../private'}]);
  assert.equal(data.length,1);
  assert.equal(data[0].stream_icon,'');
  assert.equal(data[0].token,undefined);
  assert.throws(()=>sanitize(account(),'',{user_info:{auth:0}}));
  assert.throws(()=>sanitize(account(),'get_series',Array(60001)));
});
test('playlist keys, separate audio, segments and artwork are bound to the correct session',()=>{
  const session = account();
  const base = new URL(session.server+'/video/index.m3u8');
  const playlist = rewriteManifest('#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,URI="audio.m3u8"\n#EXT-X-KEY:METHOD=AES-128,URI="key"\nsegment.ts',base,session);
  assert.equal(playlist.match(/\/media\//g).length,3);
  const token = playlist.split('/media/').at(-1);
  assert.equal(openLink(session,token,'media').pathname,'/video/segment.ts');
  assert.throws(()=>openLink(account(),token,'media'));
  assert.throws(()=>openLink(session,token,'art'));
  assert.throws(()=>mediaLink(session,new URL('https://unapproved.invalid')));
  for (const path of ['https://elsewhere.invalid/clip','http://provider.invalid/b','data:text/html,hello','//127.0.0.1/']) {
    assert.throws(()=>rewriteManifest('#EXTM3U\n'+path,base,session));
  }
});
test('API redirects and unapproved stream redirects stop before a second request',async()=>{
  let requests=0;
  const transport=async()=>{requests++; return {statusCode:302,headers:{location:'https://other.invalid/path'},destroy(){}}};
  for(const api of [true,false]) await assert.rejects(upstream(account(),new URL('https://provider.invalid'),{api,transport}));
  assert.equal(requests,2);
  await assert.rejects(bounded(Readable.from([Buffer.alloc(10),Buffer.alloc(1)]),10));
});
test('login creates a clean session, gates data, rejects other origins and revokes access on logout',async t=>{
  const server = createServer();
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close()});
  const origin='http://127.0.0.1:'+server.address().port;
  const getCatalog=async(session,action)=>action ? [] : {user_info:{auth:1,allowed_output_formats:['m3u8']}};
  server.on('request',createHandler({origin,getCatalog}));
  const home=await fetch(origin);
  assert.equal(home.status,200);
  assert.match(home.headers.get('content-security-policy'),/frame-ancestors 'none'/);
  assert.equal((await fetch(origin+'/catalog?action=get_live_streams')).status,401);
  const headers={origin,'content-type':'application/json','x-aerial':'1'};
  const body=JSON.stringify({user:'user',password:'private-value',address:'https://provider.invalid'});
  const post=(hdr)=>fetch(origin+'/session',{method:'POST',headers:hdr,body});
  assert.equal((await post({...headers,origin:'https://other.invalid'})).status,403);
  const response=await post(headers);
  assert.equal(response.status,200);
  assert.doesNotMatch(await response.text(),/private-value/);
  const cookie=response.headers.get('set-cookie');
  assert.match(cookie,/HttpOnly; SameSite=Strict/);
  headers.cookie=cookie.split(';')[0];
  const get=()=>fetch(origin+'/catalog?action=get_live_streams',{headers});
  assert.equal((await get()).status,200);
  assert.equal((await fetch(origin+'/session',{method:'DELETE',headers})).status,204);
  assert.equal((await get()).status,401);
});
