import net from 'node:net';

const host = process.argv[2] || '127.0.0.1';
const port = Number(process.argv[3] || 7300);

const payloads = [
  'GET //[ HTTP/1.1\r\nHost: x\r\n\r\n',
  'GET /%zz HTTP/1.1\r\nHost: x\r\n\r\n',
  'GET http://[::1 HTTP/1.1\r\nHost: x\r\n\r\n',
  'GET / HTTP/1.1\r\nHost: x\r\nCookie: dsh_host=%zz\r\n\r\n',
  'PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n',
];

function send(raw) {
  return new Promise((resolve) => {
    const socket = net.connect(port, host, () => socket.write(raw));
    let data = '';
    const done = (label) => {
      socket.destroy();
      resolve(`${label}: ${data.split('\r\n')[0] || '(no response)'}`);
    };
    socket.on('data', (chunk) => {
      data += chunk.toString('latin1');
      if (/\r\n\r\n/.test(data)) done('ok');
    });
    socket.on('error', (error) => resolve(`error: ${error.message}`));
    setTimeout(() => done('timeout'), 3000).unref();
  });
}

let failed = false;
for (const raw of payloads) {
  const result = await send(raw);
  console.log(`malformed: ${JSON.stringify(raw.slice(0, 24))} -> ${result}`);
  if (result.startsWith('error')) failed = true;
}
process.exit(failed ? 1 : 0);
