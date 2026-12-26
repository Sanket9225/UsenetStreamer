require('./helpers');
const test = require('node:test');
const assert = require('node:assert');
const net = require('node:net');
const readline = require('node:readline');
const { createNntpClient } = require('../src/services/triage');

// Logs in to a server that handles the password in its own way.
async function login(t, onPassword) {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.write('200 ready\r\n');
    readline.createInterface({ input: socket }).on('line', (line) => {
      if (/^AUTHINFO USER/i.test(line)) socket.write('381 password please\r\n');
      else if (/^AUTHINFO PASS/i.test(line)) onPassword(socket);
      else socket.write('500 unknown\r\n');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { sockets.forEach((socket) => socket.destroy()); server.close(); });
  return createNntpClient({ host: '127.0.0.1', port: server.address().port, user: 'user', pass: 'pass' });
}

test('a login may be slow, but not stall', { concurrency: true }, async (t) => {
  const accept = (socket) => socket.write('281 welcome\r\n');
  await Promise.all([
    t.test('a login of six seconds works', (t2) => login(t2, (socket) => setTimeout(accept, 6000, socket))),
    t.test('a server that never answers is given up', (t2) => assert.rejects(login(t2, () => {}), /timed out/)),
    t.test('a server that hangs up fails right away', async (t2) => {
      const start = Date.now();
      await assert.rejects(login(t2, (socket) => socket.end()), /closed during login/);
      assert.ok(Date.now() - start < 2000);
    }),
  ]);
});
