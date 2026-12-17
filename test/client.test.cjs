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
    return { value:'',textContent:'',hidden:true,children:[],dataset:{},classList:{add(){},remove(){},toggle(){}},
      append(...xs){this.children.push(...xs)},replaceChildren(...xs){this.children=xs},
      setAttribute(){},removeAttribute(){},querySelectorAll(){return this.children},
      addEventListener(){},focus(){ctx.document.activeElement=this},click(){this.onclick()},pause(){},load(){},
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

test('movies and series load beyond 24 MiB and 60,000 titles',async()=>{
  const total=60021, encoder=new TextEncoder();
  const {run}=harness(async url=>{
    if(url.searchParams.get('action').endsWith('_categories')) return Response.json([{category_id:8,category_name:'Cinema'}]);
    let next=0;
    return new Response(new ReadableStream({pull(c){
      const start=next,batch=[];
      for(let i=0;i<300 && next<total;i++,next++)
        batch.push(JSON.stringify({stream_id:next,series_id:next,name:'Title '+next,category_id:8,plot:'x'.repeat(400)}));
      c.enqueue(encoder.encode((start?',':'[')+batch.join(',')+(next===total?']':'')));
      if(next===total)c.close();
    }}));
  });
  run("const p=new Provider('http://tv.example','u','p')");
  for(const kind of ['movie','series']){
    const items=await run("p.catalog('"+kind+"')");
    assert.equal(items.length,total);
    assert.equal(items.at(-1).name,'Title 60020');
    assert.equal(items.at(-1).categories[0],'Cinema');
    assert.equal('plot' in items.at(-1),false);
  }
});

test('streaming handles split UTF-8, escapes and nested rows and rejects incomplete catalogs',async()=>{
  const {ctx,run}=harness();
  const row={name:'Ciné 📺 },] " \\',meta:[{part:1},[1,2]]};
  for(const [input,valid] of [[JSON.stringify([row,row]),true],['[]',true],['[{"id":1},]',false],['[{}',false],['{}',false],['[] extra',false]]){
    ctx.source=new Response(new ReadableStream({start(c){for(const b of new TextEncoder().encode(input))c.enqueue(Uint8Array.of(b)); c.close()}}));
    ctx.items=[];
    const parsed=run('readCatalog(source,row=>items.push(row),()=>{})');
    if(!valid) {await assert.rejects(parsed,/catalog/);continue;}
    await parsed;
    assert.deepEqual(JSON.parse(JSON.stringify(ctx.items)),JSON.parse(input));
  }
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
  ctx.window.AVPlayer=class{on(){} isMSE(){return false} setVolume(){} async load(url,opts){assert.equal(opts.http.credentials,'omit');urls.push(url)} async play(){} async destroy(){} getStreams(){return []}getSelectedAudioStreamId(){return -1}};
  run('playerLibrary = Promise.resolve(window.AVPlayer)');
  for(const ext of ['mp4','mkv','webm','avi','mov']){
    await run("player.stop();player.open('https://tv.example/1."+ext+"')");
  }
  assert.equal(urls.length,5);
  run('player.stop()');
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

test('direct HLS accepts rotating CDNs and rejects unsafe targets before loading',()=>{
  const {run}=harness();
  const allow = run("value => mediaTargetAllowed(value,new URL('https://tv.example/live'))");
  for (const url of ['https://edge1.example/video','https://edge2.example:8443/key','https://[2606:4700::1]/a'])
    assert.equal(allow(url),true,url);
  for (const url of ['http://edge.example/','file:///video','data:text/plain,abc','https://user@cdn.example/',
    'https://127.1/','https://0x7f000001/','https://10.1.1.1/','https://192.168.1.3/','https://169.254.169.254/',
    'https://[::ffff:127.0.0.1]/','https://[fc00::1]/','https://localhost./','https://router.local/'])
    assert.equal(allow(url),false,url);
  assert.ok(run("mediaTargetAllowed('http://192.168.1.2:8080/key',new URL('http://192.168.1.2:8080/live'))"));
  const Loader = run("guardedLoader(class {load(ctx,cfg,cb){cb.onSuccess({url:cfg.final})}},new URL('https://tv.example'))");
  const loader = new Loader();
  const events = [];
  const cb = {onSuccess:()=>events.push('ok'),onError:()=>events.push('blocked')};
  loader.load({url:'https://localhost/key'},{},cb);
  loader.load({url:'https://tv.example/list'},{final:'https://[::1]/'},cb);
  loader.load({url:'https://cdn.example/list'},{final:'https://edge.example/list'},cb);
  assert.deepEqual(events,['blocked','blocked','ok']);
});
