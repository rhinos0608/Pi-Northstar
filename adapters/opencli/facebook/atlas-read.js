import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, AuthRequiredError, CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';

// Only exact Facebook read destinations; no arbitrary URL navigation.
function target(kind, value) {
  const raw = String(value ?? '').trim();
  if (kind === 'user-posts') {
    // Reserved-path list mirrors FACEBOOK_RESERVED_PATHS in src/social/social-contract.ts,
    // the contract owner; this standalone JS adapter cannot import it.
    if (!/^[A-Za-z0-9][A-Za-z0-9.]{0,149}$/.test(raw) || /^(groups|people|profile.php|marketplace|watch|reels|stories|events|pages|friends|messages|notifications|settings|login|signup|help|search|home|explore|videos|photos|gaming|memories|saved|jobs|ads|feeds|me|share|l.php|login.php|watch.php|privacy|terms)$/i.test(raw)) throw new ArgumentError('Invalid Facebook profile identifier');
    return /^\d+$/.test(raw) ? 'https://www.facebook.com/profile.php?id='+raw : 'https://www.facebook.com/'+encodeURIComponent(raw)+'/';
  }
  if (kind !== 'post') {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,149}$/.test(raw)) throw new ArgumentError('Invalid Facebook group identifier');
    return 'https://www.facebook.com/groups/' + encodeURIComponent(raw) + '/';
  }
  let u;
  try { u = new URL(raw); } catch { throw new ArgumentError('Facebook post requires a canonical post URL'); }
  if (u.protocol !== 'https:' || !['facebook.com','www.facebook.com','m.facebook.com'].includes(u.hostname) || u.username || u.password || u.port) throw new ArgumentError('Invalid Facebook post host');
  const p = u.pathname;
  if (!/^\/(?:groups\/[\w.-]+\/(?:posts|permalink)\/[\w.-]+|[\w.-]+\/posts\/[\w.-]+|posts\/[\w.-]+)\/?$/.test(p) && !( /^\/(?:permalink|story)\.php$/.test(p) && /^[\w.-]+$/.test(u.searchParams.get('story_fbid') || '') && /^\d+$/.test(u.searchParams.get('id') || ''))) throw new ArgumentError('Unsupported Facebook post URL shape');
  const canonical = new URL(p, 'https://www.facebook.com');
  for (const key of ['story_fbid','id']) if (u.searchParams.has(key)) canonical.searchParams.set(key,u.searchParams.get(key));
  return canonical.href;
}
function extract(kind, limit, expected) {
  return `(() => {
    const kind = ${JSON.stringify(kind)}, limit = ${limit}, expected = ${JSON.stringify(expected)};
    const clean = v => String(v || '').replace(/[\\u200b-\\u200f\\u202a-\\u202e\\u2060\\ufeff]/g,'').replace(/\\s+/g,' ').trim();
    const dialog = kind === 'post' ? Array.from(document.querySelectorAll('[role="dialog"]')).find(d=>d.querySelector('[role="article"],[data-ad-preview="message"],[data-ad-comet-preview="message"]')) : undefined;
    const main = dialog || document.querySelector('[role="main"]') || document.body;
    const body = clean(main.innerText);
    if (/^\\/(login|checkpoint)(\\/|$|\\.php)/.test(location.pathname) || /You must log in to continue/i.test(body)) return {status:'auth',rows:[]};
    const wanted = new URL(expected);
    const loc = new URL(location.href);
    const norm = p => p.replace(/\\/+$/,'');
    if (!['www.facebook.com','facebook.com','m.facebook.com'].includes(loc.hostname)) return {status:'wrong',rows:[]};
    if (kind === 'user-posts') {
      if (norm(loc.pathname).toLowerCase() !== norm(wanted.pathname).toLowerCase() || (wanted.searchParams.has('id') && loc.searchParams.get('id') !== wanted.searchParams.get('id'))) return {status:'wrong',rows:[]};
    } else if (kind !== 'post' && !(norm(loc.pathname)===norm(wanted.pathname)||norm(loc.pathname).startsWith(norm(wanted.pathname)+'/'))) return {status:'wrong',rows:[]};
    if (kind === 'group') {
      const name = clean(main.querySelector('h1')?.innerText || document.querySelector('h1')?.innerText);
      return {status:'ok',rows:name && !/^(Facebook|Groups)$/i.test(name) ? [{name,url:expected}] : []};
    }
    const rows = [], seen = new Set();
    const isComment = el => Boolean(el?.closest('[role="article"][aria-label^="Comment by"]'));
    const roots = Array.from(main.querySelectorAll('[role="article"]')).filter(x => !isComment(x) && !x.parentElement?.closest('[role="article"]') && x.querySelector('[data-ad-preview="message"],[data-ad-comet-preview="message"]'));
    const menus = Array.from(main.querySelectorAll('[aria-label]')).filter(el => /^(Actions for this post(?: by .+)?|此帖子的操作|针对此帖子的操作|贴文的操作)$/i.test(el.getAttribute('aria-label') || ''));
    const landmarks = new Set(['main','feed','banner','navigation','complementary','contentinfo','region']);
    for (const menu of menus) {
      let best = null, node = menu.parentElement;
      for (let depth=0; depth<22 && node && node!==main && node!==document.body; depth++,node=node.parentElement) {
        if (landmarks.has(node.getAttribute('role')) || menus.filter(m=>node.contains(m)).length!==1) break;
        best=node;
      }
      if (best && !roots.some(r=>r.contains(best)||best.contains(r))) roots.push(best);
    }
    const messages = Array.from(main.querySelectorAll('[data-ad-preview="message"],[data-ad-comet-preview="message"]')).filter(e=>!isComment(e));
    for (const message of messages) {
      if (roots.some(r=>r.contains(message))) continue;
      for (let node=message.parentElement;node && node!==main && node!==document.body;node=node.parentElement) {
        if (messages.filter(m=>node.contains(m)).length!==1 || landmarks.has(node.getAttribute('role'))) break;
        if (menus.some(m=>node.contains(m)) && node.querySelector('a[href*="/posts/"],a[href*="/permalink/"],a[href*="story.php"],a[href*="permalink.php"]')) {
          roots.push(node); break;
        }
      }
    }
    for (const el of roots) {
      let content = clean(Array.from(el.querySelectorAll('[data-ad-preview="message"],[data-ad-comet-preview="message"]')).filter(x=>!isComment(x)).map(x=>x.innerText).filter(Boolean).join(' '));
      const authorMenu = menus.find(m=>el.contains(m));
      const menuAuthor = clean(authorMenu?.getAttribute('aria-label')).replace(/^Actions for this post by /i,'');
      const author = menuAuthor && !/^Actions for this post$/i.test(menuAuthor) ? menuAuthor : clean(el.querySelector('h2 a,h3 a,h4 a,strong a')?.innerText);
      if (!content && kind==='user-posts') continue;
      if (!content) {
        const blocks=Array.from(el.querySelectorAll('[dir="auto"]')).filter(x=>!isComment(x)&&!x.querySelector('[dir="auto"]')).map(x=>clean(x.innerText)).filter(t=>t.length>15 && t!==author && !/^(Like|Comment|Share|Send|Follow|See more|Sponsored|All reactions|View .*comments|Write a comment|Reply)/i.test(t));
        content=Array.from(new Set(blocks)).join(' ').slice(0,5000);
      }
      let url; const commentParents = new Set();
      for (const a of el.querySelectorAll('a[href]')) {
        try { const u = new URL(a.href); if (u.hostname !== 'www.facebook.com' && u.hostname !== 'facebook.com') continue;
          if (/\\/(?:posts|permalink)\\/[^/]+/.test(u.pathname) || /^\\/(?:story|permalink)\\.php$/.test(u.pathname)) {
            const v = new URL(u.pathname,'https://www.facebook.com');
            for(const key of ['story_fbid','id']) if(u.searchParams.has(key)) v.searchParams.set(key,u.searchParams.get(key));
            if (isComment(a) || u.searchParams.has('comment_id') || u.searchParams.has('reply_comment_id')) { commentParents.add(v.href); continue; }
            url=v.href; break;
          }
        } catch {}
      }
      if (!url && commentParents.size===1 && authorMenu && content) url=Array.from(commentParents)[0];
      if (kind === 'group-posts' && url && !new URL(url).pathname.startsWith(norm(wanted.pathname)+'/')) continue;
      if (kind === 'post') {
        const id = wanted.searchParams.get('story_fbid') || norm(wanted.pathname).split('/').pop();
        const currentId=loc.searchParams.get('story_fbid')||norm(loc.pathname).split('/').pop();
        if (!url && currentId===id && (dialog || roots.length===1) && (el.querySelector('[data-ad-preview="message"],[data-ad-comet-preview="message"]') || menus.some(m=>el.contains(m)))) url=expected;
        if (!url || !(new URL(url).searchParams.get('story_fbid') === id || norm(new URL(url).pathname).split('/').pop() === id)) continue;
      }
      if (!url || !content || seen.has(url)) continue;
      if (kind==='user-posts' && !wanted.searchParams.has('id') && !new URL(url).pathname.toLowerCase().startsWith(norm(wanted.pathname).toLowerCase()+'/posts/')) continue;
      const truncated = /(?:…|\\.\\.\\.)?\\s*See more$/i.test(content);
      seen.add(url); rows.push({url,content,author,...(truncated?{truncated:true}:{})});
      if (rows.length >= limit) break;
    }
    return {status:'ok',rows,diagnostics:{articles:roots.length,menus:menus.length,dialog:Boolean(dialog),messages:main.querySelectorAll('[data-ad-preview="message"],[data-ad-comet-preview="message"]').length,postLinks:main.querySelectorAll('a[href*="/posts/"],a[href*="/permalink/"]').length,privateGroup:/private group|only members can see/i.test(body)}};
  })()`;
}
for (const [name,kind] of [['atlas-group','group'],['atlas-group-posts','group-posts'],['atlas-post','post'],['atlas-user-posts','user-posts']]) {
  cli({site:'facebook',name,access:'read',description:'Atlas read-only Facebook '+kind,domain:'www.facebook.com',strategy:Strategy.COOKIE,browser:true,navigateBefore:false,
    args:[{name:'target',type:'str',positional:true,required:true,help:'Group ID, profile identifier, or canonical post URL'},{name:'limit',type:'int',default:10,help:'Maximum results'}],
    columns:kind==='group'?['name','url']:['author','content','url'],
    func:async(page,kwargs)=>{
      const url=target(kind,kwargs.target),limit=kind==='group'||kind==='post'?1:Number(kwargs.limit);
      if(!Number.isInteger(limit)||limit<1||limit>50) throw new ArgumentError('limit must be 1..50');
      await page.goto(url,{settleMs:3000});
      const collected=new Map(); let diagnostics;
      for(let i=0;i<5;i++){
        const result=await page.evaluate(extract(kind,limit,url));
        const r=result?.data??result;
        if(r?.status==='auth') throw new AuthRequiredError('www.facebook.com','Log into Facebook');
        if(r?.status==='wrong') throw new CommandExecutionError('Facebook redirected away from requested destination');
        if(!Array.isArray(r?.rows)) throw new CommandExecutionError('Malformed Facebook extraction');
        diagnostics=r.diagnostics;
        for(const row of r.rows) collected.set(row.url,row);
        if(collected.size>=limit) return Array.from(collected.values()).slice(0,limit);
        if(kind==='group-posts'||kind==='user-posts') await page.evaluate('window.scrollBy(0,Math.max(window.innerHeight,600))');
        await page.sleep(2);
      }
      if(collected.size) return Array.from(collected.values()).slice(0,limit);
      throw new EmptyResultError('facebook '+kind,'No verifiable matching content visible; '+JSON.stringify(diagnostics??{}));
    }});
}
