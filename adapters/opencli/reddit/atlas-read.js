import {cli, Strategy} from '@jackwener/opencli/registry';
import {ArgumentError, AuthRequiredError, CommandExecutionError, CliError} from '@jackwener/opencli/errors';

const routes = ['home','all','popular','hot','search','community','user-posts','user-comments','post','thread','comments'];
function destination(kind,target,sort,time) {
  const base='https://www.reddit.com';
  const name=()=>{if(!/^[A-Za-z0-9_][A-Za-z0-9_-]{1,24}$/.test(target)) throw new ArgumentError('Invalid Reddit name');return encodeURIComponent(target)};
  const id=()=>{if(!/^[a-z0-9]{4,12}$/i.test(target)) throw new ArgumentError('Invalid Reddit post ID');return target.toLowerCase()};
  switch(kind){
    case 'home':return base+'/';
    case 'all':return base+'/r/all/';
    case 'popular':return base+'/r/popular/';
    case 'hot':return base+'/hot/';
    case 'community':if(!['hot','new','top','rising'].includes(sort))throw new ArgumentError('Invalid community sort');return base+'/r/'+name()+'/'+sort+'/';
    case 'user-posts':return base+'/user/'+name()+'/submitted/';
    case 'user-comments':return base+'/user/'+name()+'/comments/';
    case 'post':case 'thread':case 'comments':return base+'/comments/'+id()+'/';
    case 'search':{
      if(!target.trim()||target.length>2000||!['relevance','hot','top','new','comments'].includes(sort)||!['hour','day','week','month','year','all'].includes(time))throw new ArgumentError('Invalid search parameters');
      return base+'/search/?'+new URLSearchParams({q:target,type:'posts',sort,t:time});
    }
    default:throw new ArgumentError('Invalid Reddit route');
  }
}
function readPage(kind,expected,target,limit) {
  return `(() => {
    const kind=${JSON.stringify(kind)}, expected=new URL(${JSON.stringify(expected)}), target=${JSON.stringify(target)}, limit=${limit};
    const clean=v=>String(v??'').replace(/\\s+/g,' ').trim();
    const norm=p=>p.replace(/\\/+$/,'').toLowerCase()||'/';
    const loc=new URL(location.href), body=clean(document.body?.innerText).slice(0,3500);
    if(/blocked by network security|you.ve been blocked/i.test(body))return {status:'blocked'};
    if(/too many requests|rate limit exceeded/i.test(body))return {status:'rate'};
    if(/^(?:\\/login|\\/account\\/login|\\/challenge)/.test(loc.pathname))return {status:'auth'};
    const detail=['post','thread','comments'].includes(kind);
    const postPath=p=>/^\\/r\\/([A-Za-z0-9_]+)\\/comments\\/([a-z0-9]+)(?:\\/[^/?#]+)?\\/?$/i.exec(p);
    const match=postPath(loc.pathname);
    let same=loc.origin===expected.origin&&(detail?match?.[2]?.toLowerCase()===target.toLowerCase()||norm(loc.pathname)===norm(expected.pathname):norm(loc.pathname)===norm(expected.pathname));
    if(kind==='search')same=same&&loc.searchParams.get('q')===expected.searchParams.get('q')&&(loc.searchParams.get('sort')||'relevance')===expected.searchParams.get('sort')&&(loc.searchParams.get('t')||'all')===expected.searchParams.get('t')&&(!loc.searchParams.has('type')||loc.searchParams.get('type')==='posts');
    if(!same)return {status:'wrong',path:loc.pathname};
    const integer=v=>v!==null&&v!==''&&/^-?\\d+$/.test(String(v))?Number(v):undefined;
    const date=v=>{const n=Date.parse(v||'');return Number.isFinite(n)?n/1000:undefined};
    const permalink=v=>{try{const u=new URL(v,expected.origin);return u.origin===expected.origin&&postPath(u.pathname)?u.pathname:undefined}catch{return undefined}};
    const posts=[],seen=new Set();
    const add=p=>{if(!p.id||!p.title||!p.permalink||seen.has(p.id))return;seen.add(p.id);posts.push(p)};
    for(const p of document.querySelectorAll('shreddit-post')){
      const path=permalink(p.getAttribute('permalink')),m=path&&postPath(path);
      if(!m||p.getAttribute('id')!=='t3_'+m[2])continue;
      if(detail&&m[2]!==target.toLowerCase())continue;
      if(kind==='community'&&m[1].toLowerCase()!==target.toLowerCase())continue;
      if(kind==='user-posts'&&p.getAttribute('author')?.toLowerCase()!==target.toLowerCase())continue;
      const text=clean(p.querySelector('[slot="text-body"],[slot="text"],[data-testid="post-content"]')?.innerText).slice(0,12000);
      add({id:m[2],title:clean(p.getAttribute('post-title')||p.querySelector('[slot="title"],h1')?.innerText),subreddit:m[1],author:p.getAttribute('author')||undefined,permalink:path,score:integer(p.getAttribute('score')),num_comments:integer(p.getAttribute('comment-count')),created_utc:date(p.getAttribute('created-timestamp')),selftext:text||undefined});
    }
    if(kind==='search')for(const unit of document.querySelectorAll('[data-testid="search-post-unit"]')){
      const anchor=unit.querySelector('a[data-testid="post-title-text"],a[data-testid="post-title"]'),path=permalink(anchor?.getAttribute('href')),m=path&&postPath(path);
      if(!m)continue;
      const counters=unit.querySelectorAll('[data-testid="search-counter-row"] faceplate-number');
      add({id:m[2],title:clean(anchor?.innerText),subreddit:m[1],permalink:path,score:integer(counters[0]?.getAttribute('number')),num_comments:integer(counters[1]?.getAttribute('number')),created_utc:date(unit.querySelector('time')?.getAttribute('datetime'))});
    }
    const comments=[],byId=new Map();
    for(const c of document.querySelectorAll('shreddit-comment')){
      const fullname=c.getAttribute('thingid'),post=c.getAttribute('postid'),author=c.getAttribute('author');
      const text=clean(c.querySelector('[slot="comment"]')?.innerText).slice(0,12000);
      if(!/^t1_[a-z0-9]+$/i.test(fullname||'')||!/^t3_[a-z0-9]+$/i.test(post||'')||!text)continue;
      if(detail&&post!=='t3_'+target.toLowerCase())continue;
      if(kind==='user-comments'&&author?.toLowerCase()!==target.toLowerCase())continue;
      if(byId.has(fullname))continue;
      const parent=c.parentElement?.closest('shreddit-comment')?.getAttribute('thingid')||c.getAttribute('parentid');
      const path=c.getAttribute('permalink');
      const row={id:fullname.slice(3),name:fullname,link_id:post,parent_id:parent|| (integer(c.getAttribute('depth'))===0?post:undefined),author:author||undefined,body:text,score:integer(c.getAttribute('score')),created_utc:date(c.getAttribute('created')),permalink:typeof path==='string'&&path.startsWith('/r/')?path:undefined,replies:[]};
      byId.set(fullname,row);comments.push(row);
    }
    const forest=[];
    for(const c of comments){const p=byId.get(c.parent_id);if(p&&p!==c)p.replies.push(c);else forest.push(c)}
    const account=Boolean(document.querySelector('[aria-label="Expand user menu"],[data-testid="user-menu"],#expand-user-drawer-button'))&&!/^(log in|sign up)$/i.test(clean(document.querySelector('[aria-label="Log In"]')?.innerText));
    const explicitEmpty=kind==='search'&&/no (?:results|posts) found|couldn.t find any results|there are no results/i.test(body);
    const emptyComments=detail&&posts.length&&posts[0].num_comments===0;
    return {status:'ok',posts:posts.slice(0,limit),comments:kind==='user-comments'?comments.slice(0,limit).map(({replies,...c})=>c):forest.slice(0,limit),commentCount:comments.length,account,explicitEmpty,emptyComments};
  })()`;
}
for(const kind of routes)cli({
  site:'reddit',name:'atlas-'+kind,access:'read',description:'Atlas rendered Reddit '+kind,domain:'www.reddit.com',strategy:Strategy.COOKIE,browser:true,navigateBefore:false,
  args:[...(['search','community','user-posts','user-comments','post','thread','comments'].includes(kind)?[{name:'target',positional:true,required:true,type:'string'}]:[]),{name:'limit',type:'int',default:10},{name:'sort',type:'string',default:kind==='search'?'relevance':'hot'},{name:'time',type:'string',default:'all'}],
  columns:['id','title','author','subreddit','permalink','score','num_comments','created_utc','selftext','body','link_id','parent_id','name','post','comments','partial'],
  func:async(page,args)=>{
    const target=String(args.target??''),limit=Number(args.limit),url=destination(kind,target,String(args.sort),String(args.time));
    if(!Number.isInteger(limit)||limit<1||limit>100)throw new ArgumentError('limit must be 1..100');
    await page.goto(url,{settleMs:1500});
    const seen=new Map();let best=null,last=null;
    const detail=['post','thread','comments'].includes(kind);
    for(let i=0;i<6;i++){
      const raw=await page.evaluate(readPage(kind,url,target,limit));const r=raw?.data??raw;last=r;
      if(r?.status==='blocked')throw new CliError('SECURITY_BLOCK','Reddit rendered page blocked by network security');
      if(r?.status==='rate')throw new CliError('RATE_LIMITED','Reddit rendered page rate limited');
      if(r?.status==='auth')throw new AuthRequiredError('reddit.com');
      if(r?.status==='ok'){
        if(kind==='home'&&!r.account)throw new AuthRequiredError('reddit.com','Personalized home requires an authenticated session');
        if(detail){
          if(r.posts.length&&(!best||r.commentCount>=best.commentCount))best=r;
          if(best&&(kind==='post'||best.emptyComments||best.commentCount>=Math.max(1,kind==='thread'?limit-1:limit)))break;
        }else{
          for(const row of kind==='user-comments'?r.comments:r.posts)if(!seen.has(row.id))seen.set(row.id,row);
          if(seen.size>=limit||r.explicitEmpty)break;
        }
      }
      if(i<5){if(r?.status==='ok')await page.evaluate('window.scrollBy(0,Math.max(window.innerHeight,600))');await page.sleep(1);}
    }
    if(last?.status==='wrong')throw new CommandExecutionError('Reddit redirected away from requested route: '+last.path);
    if(detail&&best){if(kind!=='post'&&!best.commentCount&&!best.emptyComments)throw new CommandExecutionError('No verifiable rendered comments');return [{post:best.posts[0],comments:kind==='post'?[]:best.comments,partial:kind!=='post'&&!best.emptyComments}];}
    if(seen.size)return [...seen.values()].slice(0,limit);
    if(last?.explicitEmpty)return [];
    throw new CommandExecutionError('No verifiable rendered Reddit rows for requested route');
  }
});
