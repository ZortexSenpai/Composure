// A bad connection: forwards to a local port at a limited speed, and resets every connection
// after some data. Prints a line per reset.   node flaky-proxy.js PORT TARGET LIMIT_MB MB_PER_SECOND

import net from 'node:net';

const [port, target, limit, speed] = process.argv.slice(2).map(Number);

net.createServer((client) => {
  const server = net.connect(target, '127.0.0.1');
  const started = Date.now();
  let bytes = 0;
  const reset = () => [client, server].forEach((socket) => socket.destroyed || socket.resetAndDestroy());
  for (const [from, to] of [[client, server], [server, client]]) {
    from.on('error', reset);
    from.on('close', () => to.end());
    from.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > limit * 1e6) {
        console.log(`reset after ${Math.round(bytes / 1e6)} MB`);
        reset();
        return;
      }
      to.write(chunk);
      const early = bytes / (speed * 1e3) - (Date.now() - started);
      if (early > 5) {
        from.pause();
        setTimeout(() => from.resume(), early);
      }
    });
  }
}).listen(port, '127.0.0.1', () => console.log('ready'));
