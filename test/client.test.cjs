const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { pathToFileURL } = require('node:url');
const root = path.resolve(__dirname,'..');
const code = file => fs.readFileSync(path.join(root,file),'utf8');

function harness(fetch) {
  const nodes = new Map();
  function node() {
    return { value:'',textContent:'',hidden:true,children:[],dataset:{},classList:{remove(){},toggle(){}},
      append(...xs){this.children.push(...xs)},replaceChildren(...xs){this.children=xs},
      setAttribute(){},removeAttribute(){},querySelectorAll(){return this.children},
      focus(){ctx.document.activeElement=this},click(){this.onclick()},pause(){},load(){},
      play(){return Promise.reject(Object.assign(Error(),{name:'NotSupportedError'}))}
    };
  }
  const el=id=>{if(!nodes.has(id)) nodes.set(id,node()); return nodes.get(id);};
  const ctx=vm.createContext({ URL,URLSearchParams,AbortController,TextDecoder,TextEncoder,setTimeout,clearTimeout,fetch,atob,
    window:{isSecureContext:true,addEventListener(){}},location:{protocol:'file:'},navigator:{},
    ResizeObserver:class{observe(){}},document:{baseURI:pathToFileURL(path.join(root,'index.html')).href,
      getElementById:el,createElement:node,createDocumentFragment:node,addEventListener(){},querySelectorAll:()=>[],head:node()}});
  const run=s=>vm.runInContext(s,ctx);
  for(const file of ['library.js','player.js','app.js'])run(code(file));
  return {ctx,el,run};
}

test('direct file login uses HTTPS, rejects API redirects and omits cookies and referrers',async()=>{
  let req;
  const {run}=harness(async(url,init)=>{req={url,init};return Response.json({user_info:{auth:1}})});
  await run("const p=new Provider('https://tv.example/sub', 'name', 'pass'); p.authenticate()");
  assert.equal(req.url.origin,'https://tv.example');
  assert.equal(req.url.pathname,'/sub/player_api.php');
  assert.equal(req.init.credentials,'omit');assert.equal(req.init.redirect,'error');assert.equal(req.init.referrerPolicy,'no-referrer');
  for(const url of ['ftp://tv.example','https://a:b@tv.example','https://tv.example/?password=p'])
    assert.throws(()=>run('normalizeServer('+JSON.stringify(url)+')'));
  run('p.disconnect()');assert.equal(run('p.password'),'');
});

test('provider payloads and resource origins are bounded',async()=>{
  const {ctx,run}=harness();
  ctx.response=new Response('123456789');
  await assert.rejects(run('readJson(response,8)'),/too large/);
  assert.equal(run("poster('https://other.example/poster','https://tv.example')"),'');
  assert.equal(run("poster('/cover.jpg','https://tv.example')"),'https://tv.example/cover.jpg');
  assert.equal(run("validId('../outside')"),false);
});

test('category text filters independently of title search and resets to All categories',()=>{
  const {run,el}=harness();
  run("listings=[{name:'One',categories:['French']},{name:'Two',categories:['English']}]; updateCategories()");
  el('search').value='Two';el('category').click();el('categoryFilter').value='ENg';el('categoryFilter').oninput();
  const options=el('categoryOptions').children[0].children;
  assert.deepEqual(options.map(b=>b.textContent),['All categories','English']);
  options[1].click();assert.equal(el('category').value,'English');assert.equal(el('search').value,'Two');
  el('category').click();el('categoryOptions').children[0].children[0].click();assert.equal(el('category').value,'');
});

test('all movie and episode extensions use the same engine',async()=>{
  const {ctx,run}=harness();
  const urls=[];
  ctx.window.AVPlayer=class{on(){} async load(url,opts){assert.equal(opts.http.credentials,'omit');urls.push(url)} async play(){} async destroy(){} getStreams(){return []}getSelectedAudioStreamId(){return -1}};
  run('playerLibrary = Promise.resolve(window.AVPlayer)');
  for(const ext of ['mp4','mkv','webm','avi','m3u8']){
    await run("player.stop();player.open('https://tv.example/1."+ext+"')");
  }
  assert.equal(urls.length,5);
});

test('all bundled decoder and audio modules load as classic scripts from file and compile',async()=>{
  const {ctx,run}=harness();
  ctx.document.head.append=script=>{run(fs.readFileSync(require('node:url').fileURLToPath(script.src),'utf8'));script.onload()};
  const names=run("[...decoders.values(),'resample','stretchpitch']");
  for(const name of names){
    const bytes=await run('loadCodec('+JSON.stringify(name)+')');
    assert(await WebAssembly.compile(bytes));
  }
});

test('HTTP direct and connector URLs work without prompting',async()=>{
  const {run}=harness(async()=>Response.json({user_info:{auth:1}}));
  await run("new Provider('http://tv.example','u','p').authenticate()");
  assert.equal(run("new Provider('http://tv.example','u','p','http://localhost/upstream').stream({kind:'movie',id:1,ext:'mkv'})"),'http://localhost/upstream/movie/u/p/1.mkv');
});
