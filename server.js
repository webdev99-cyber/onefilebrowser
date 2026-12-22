// Tiny web proxy for the single-file browser page.
// Deploy on Render as a free Node web service: build "npm install", start "npm start".
const express = require('express');
const Unblocker = require('unblocker');
const { Transform } = require('stream');

const app = express();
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
  'document.addEventListener("click",function(e){var a=e.target&&e.target.closest?e.target.closest("a[target]"):null;if(a)a.setAttribute("target","_self");},true);' +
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

app.use(unblocker);

// Used by the browser page to wake the free server up before loading a site.
app.get('/health', (req, res) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.type('text/plain').send('ok');
});

app.get('/', (req, res) => {
  res.type('text/plain').send('Proxy is running. Use /proxy/https://example.com/');
});

const port = process.env.PORT || 8080;
app.listen(port, () => console.log('Proxy listening on ' + port)).on('upgrade', unblocker.onUpgrade);
