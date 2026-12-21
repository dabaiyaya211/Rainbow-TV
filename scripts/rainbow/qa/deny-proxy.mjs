// Logging "deny-all" HTTP/HTTPS proxy for the Rainbow-TV network check (RAI-19).
//
//   node scripts/rainbow/qa/deny-proxy.mjs --port 18888 --log C:\work\qa\run\proxy.jsonl --allow 127.0.0.1:3310
//
// Every request that reaches the proxy is written to the log (one JSON line per attempt) and then
// REFUSED (HTTP 403 / CONNECT 403), except targets that match --allow (host or host:port; may repeat),
// which are forwarded. The client is started with --proxy-server / HTTP_PROXY pointing here, so a
// blocked attempt is still proof that the client tried to reach that host.
// No traffic content is stored: only time, method, host:port and (for plain HTTP) the path.
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';

const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
const port = Number(opt('--port', '18888'));
const logFile = opt('--log', 'proxy.jsonl');
const allow = args.flatMap((a, i) => (a === '--allow' ? [args[i + 1]] : []));
fs.writeFileSync(logFile, '');

const isAllowed = (host, p) => allow.some((a) => a === host || a === `${host}:${p}`);
const log = (rec) => fs.appendFileSync(logFile, JSON.stringify({ t: new Date().toISOString(), ...rec }) + '\n');

const server = http.createServer((req, res) => {
  let u;
  try { u = new URL(req.url); } catch { res.writeHead(400).end(); return; }
  const p = Number(u.port || 80);
  if (!isAllowed(u.hostname, p)) {
    log({ kind: 'http', method: req.method, host: u.hostname, port: p, path: u.pathname, action: 'blocked' });
    res.writeHead(403, { 'content-type': 'text/plain' }).end('blocked by RAI-19 network check');
    return;
  }
  log({ kind: 'http', method: req.method, host: u.hostname, port: p, path: u.pathname, action: 'allowed' });
  const up = http.request({ host: u.hostname, port: p, path: u.pathname + u.search, method: req.method, headers: req.headers }, (r) => {
    res.writeHead(r.statusCode ?? 502, r.headers); r.pipe(res);
  });
  up.on('error', () => res.writeHead(502).end());
  req.pipe(up);
});

server.on('connect', (req, clientSocket, head) => {
  const [host, portStr] = req.url.split(':');
  const p = Number(portStr || 443);
  if (!isAllowed(host, p)) {
    log({ kind: 'connect', host, port: p, action: 'blocked' });
    clientSocket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
    return;
  }
  log({ kind: 'connect', host, port: p, action: 'allowed' });
  const up = net.connect(p, host, () => {
    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    up.write(head); up.pipe(clientSocket); clientSocket.pipe(up);
  });
  up.on('error', () => clientSocket.end());
  clientSocket.on('error', () => up.destroy());
});

server.listen(port, '127.0.0.1', () => console.log(`deny-proxy listening on 127.0.0.1:${port}, log=${logFile}, allow=[${allow.join(', ')}]`));
