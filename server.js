// Tiny web proxy for the single-file browser page.
// Deploy on Render as a free Node web service: build "npm install", start "npm start".
const express = require('express');
const Unblocker = require('unblocker');
const { Transform } = require('stream');
const https = require('https');
require('dns').setDefaultResultOrder('ipv4first');

// Never let one bad upstream connection take the whole server down.
process.on('uncaughtException', (e) => console.error('uncaught:', (e && (e.code || e.message)) || e));
process.on('unhandledRejection', (e) => console.error('unhandled:', (e && (e.code || e.message)) || e));

const app = express();
// Render terminates HTTPS in front of this server. Trust its forwarded headers so the proxy builds
// https:// redirect addresses (plain http:// ones are blocked as mixed content inside the page).
app.set('trust proxy', true);
const PREFIX = '/proxy/';

// Let the page be shown inside an iframe: drop headers that forbid framing.
function allowFraming(data) {
  const h = data.headers;
  delete h['x-frame-options'];
  delete h['content-security-policy'];
  delete h['content-security-policy-report-only'];
}

// Small script added to every HTML page so the browser page can show the current
// address and drive back / forward / reload (the iframe is cross-origin otherwise).
const HELPER = '<script>(function(){if(window.top===window)return;' +
  'function cur(){var i=location.pathname.indexOf("/proxy/");' +
  'return i>=0?location.pathname.slice(i+7)+location.search+location.hash:location.href;}' +
  'function post(){try{parent.postMessage({tinyproxy:1,type:"nav",url:cur(),title:document.title},"*");}catch(e){}}' +
  'post();addEventListener("load",post);addEventListener("popstate",post);addEventListener("hashchange",post);' +
  'addEventListener("message",function(e){var d=e.data;if(!d||!d.tinyproxy)return;' +
  'if(d.type==="back")history.back();else if(d.type==="forward")history.forward();else if(d.type==="reload")location.reload();});' +
  // Keep everything inside the page: no new tabs, no escaping to the top window.
  'function fix(){var n=document.querySelectorAll("a[target],area[target],form[target],base[target]");' +
  'for(var i=0;i<n.length;i++)n[i].setAttribute("target","_self");}' +
  'fix();addEventListener("DOMContentLoaded",fix);' +
  'try{new MutationObserver(fix).observe(document.documentElement,{childList:true,subtree:true});}catch(e){}' +
  'document.addEventListener("click",function(e){var a=e.target&&e.target.closest?e.target.closest("a"):null;if(!a)return;try{var u=new URL(a.href,location.href);var d=u.searchParams.get("uddg");if(d&&(/duckduckgo\\.com$/i.test(u.hostname)||u.pathname.indexOf("/proxy/https://duckduckgo.com/")===0)){var dest=new URL(d);if(dest.protocol==="http:"||dest.protocol==="https:"){e.preventDefault();e.stopPropagation();location.href="/proxy/"+dest.href;return;}}}catch(x){}if(a.target)a.setAttribute("target","_self");},true);' +
  'window.open=function(u){if(u){location.href=/^https?:\\/\\//i.test(u)?"/proxy/"+u:u;}return null;};' +
  '})();</script>';

function injectHelper(data) {
  const type = String(data.contentType || data.headers['content-type'] || '');
  if (!/text\/html/i.test(type)) return;
  data.stream = data.stream.pipe(new Transform({
    transform(chunk, enc, cb) { cb(null, chunk); },
    flush(cb) { this.push(HELPER); cb(); },
  }));
}

const unblocker = new Unblocker({
  prefix: PREFIX,
  responseMiddleware: [allowFraming, injectHelper],
});

// Log each proxied request and how it ended (shows up in the Render logs).
app.use((req, res, next) => {
  if (req.url.startsWith(PREFIX)) {
    const t = Date.now();
    res.on('finish', () => console.log(req.method, req.url.slice(0, 110), res.statusCode, (Date.now() - t) + 'ms'));
    res.on('close', () => { if (!res.writableFinished) console.log('ABORTED', req.url.slice(0, 110), (Date.now() - t) + 'ms'); });
  }
  next();
});

// If a site does not answer, say so instead of loading forever.
const TIMEOUT_MS = Number(process.env.PROXY_TIMEOUT_MS) || 30000;
app.use(PREFIX, (req, res, next) => {
  const timer = setTimeout(() => {
    if (!res.headersSent) {
      res.status(504).type('text/html').send('<body style="font:16px -apple-system,sans-serif;padding:24px"><h2>That site did not answer</h2><p>The proxy could not reach it in time. It may be blocking this server, or it may be down. Try another site.</p></body>');
    }
  }, TIMEOUT_MS);
  res.on('close', () => clearTimeout(timer));
  next();
});

// Route DuckDuckGo's lightweight HTML search endpoint to Bing. DuckDuckGo currently
// serves an error page to proxied searches, so keep the browser's search flow usable.
app.use(PREFIX, (req, res, next) => {
  try {
    const upstream = new URL(req.originalUrl.slice(PREFIX.length));
    if (upstream.hostname === 'html.duckduckgo.com' && upstream.pathname === '/html/') {
      const query = upstream.searchParams.get('q');
      if (query) {
        return res.redirect(302, PREFIX + 'https://www.bing.com/search?q=' + encodeURIComponent(query));
      }
    }
  } catch (e) {}
  next();
});

// Resolve DuckDuckGo's outbound redirect before Unblocker sees it.
app.use(PREFIX, (req, res, next) => {
  try {
    const upstream = new URL(req.originalUrl.slice(PREFIX.length));
    if (upstream.hostname === 'duckduckgo.com' && upstream.pathname === '/l/') {
      const destination = upstream.searchParams.get('uddg');
      if (destination) {
        const target = new URL(destination);
        if (target.protocol === 'http:' || target.protocol === 'https:') {
          return res.redirect(302, PREFIX + target.href);
        }
      }
    }
  } catch (e) {}
  next();
});

app.use(unblocker);

// Used by the browser page to wake the free server up before loading a site.
app.get('/health', (req, res) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.type('text/plain').send('ok');
});

app.get('/', (req, res) => {
  res.type('text/plain').send('Proxy is running. Use /proxy/https://example.com/');
});

// One-time check at startup: which sites can this server reach? Results appear in the Render logs.
function probe(name, url) {
  const t = Date.now();
  const req = https.get(url, { timeout: 8000, headers: { 'user-agent': 'Mozilla/5.0' } }, (r) => {
    console.log('DIAG', name, '->', r.statusCode, (Date.now() - t) + 'ms'); r.resume();
  });
  req.on('timeout', () => { console.log('DIAG', name, '-> TIMEOUT'); req.destroy(); });
  req.on('error', (e) => console.log('DIAG', name, '-> ERR', e.code || e.message));
}
if (process.env.PROXY_DIAG !== '0') {
  [['example', 'https://example.com/'], ['ddg-html', 'https://html.duckduckgo.com/html/?q=test'],
   ['ddg', 'https://duckduckgo.com/?q=test'], ['bing', 'https://www.bing.com/search?q=test'],
   ['mojeek', 'https://www.mojeek.com/search?q=test'], ['wikipedia', 'https://en.wikipedia.org/wiki/Test'],
   ['google', 'https://www.google.com/search?q=test'], ['brave', 'https://search.brave.com/search?q=test'],
   ['startpage', 'https://www.startpage.com/do/search?q=test']].forEach(([n, u]) => probe(n, u));
}

const port = process.env.PORT || 8080;
app.listen(port, () => console.log('Proxy listening on ' + port)).on('upgrade', unblocker.onUpgrade);
