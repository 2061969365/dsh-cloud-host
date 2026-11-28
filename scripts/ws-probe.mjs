import net from 'node:net';
import crypto from 'node:crypto';

const host = process.argv[2] || '127.0.0.1';
const port = Number(process.argv[3] || 7300);
const key = crypto.randomBytes(16).toString('base64');

const socket = net.connect(port, host, () => {
  socket.write(
    'GET /api/remote.mux HTTP/1.1\r\n' +
      `Host: ${host}:${port}\r\n` +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Key: ${key}\r\n` +
      'Sec-WebSocket-Version: 13\r\n' +
      `Origin: http://${host}:${port}\r\n\r\n`,
  );
});

let data = '';
socket.on('data', (chunk) => {
  data += chunk.toString('latin1');
  const line = data.split('\r\n')[0];
  if (!line) return;
  console.log('ws_probe:', line);
  const code = Number(line.split(' ')[1]);
  socket.destroy();
  process.exit(code >= 100 && code < 600 ? 0 : 1);
});
socket.on('error', (error) => {
  console.error('ws_probe_error:', error.message);
  process.exit(1);
});
setTimeout(() => {
  console.error('ws_probe_timeout');
  process.exit(1);
}, 8000).unref();
