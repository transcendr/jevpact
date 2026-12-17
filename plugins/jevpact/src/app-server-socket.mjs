// Adapted from Slopware Engineer's Codex App Link 0.2.19 (CC BY 4.0).
// https://github.com/transcendr/slopware-skills/tree/f5852c2/plugins/codex-app-link
import http from 'node:http';
import { realpathSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';

export function connect(socketPath, timeoutMs) {
  return new Promise((resolve, reject) => {
    const key = randomBytes(16).toString('base64');
    const req = http.request({
      // Codex links long home paths to short socket names on macOS.
      socketPath: realpathSync(socketPath), path: '/rpc', agent: false,
      headers: { Host: 'localhost', Upgrade: 'websocket', Connection: 'Upgrade',
        'Sec-WebSocket-Key': key, 'Sec-WebSocket-Version': '13' },
    });
    const timer = setTimeout(() => req.destroy(new Error('WebSocket handshake timed out')), timeoutMs);
    req.once('error', error => { clearTimeout(timer); reject(error); });
    req.once('response', res => {
      clearTimeout(timer);
      res.destroy();
      reject(new Error(`WebSocket upgrade refused (HTTP ${res.statusCode})`));
    });
    req.once('upgrade', (res, socket, head) => {
      clearTimeout(timer);
      const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
      if (res.statusCode !== 101 || res.headers['sec-websocket-accept'] !== accept) {
        socket.destroy();
        return reject(new Error('Invalid WebSocket handshake'));
      }
      if (head.length) socket.unshift(head);
      resolve(socket);
    });
    req.end();
  });
}

export function writeFrame(socket, data, opcode = 1) {
  const size = data.length;
  const header = size < 126 ? 2 : size <= 0xffff ? 4 : 10;
  const frame = Buffer.allocUnsafe(header + 4 + size);
  frame[0] = 0x80 | opcode;
  frame[1] = 0x80 | (header === 2 ? size : header === 4 ? 126 : 127);
  if (header === 4) frame.writeUInt16BE(size, 2);
  if (header === 10) frame.writeBigUInt64BE(BigInt(size), 2);
  const mask = randomBytes(4);
  mask.copy(frame, header);
  for (let i = 0; i < size; i++) frame[header + 4 + i] = data[i] ^ mask[i % 4];
  return socket.write(frame);
}

function frameHeader(buf) {
  if (buf.length < 2) return null;
  const length = buf[1] & 127;
  const header = length === 126 ? 4 : length === 127 ? 10 : 2;
  if (buf.length < header) return null;
  if (buf[1] & 128) throw new Error('Unexpected masked server message');
  const opcode = buf[0] & 15;
  if (![0, 1, 2, 8, 9, 10].includes(opcode)) throw new Error('Unexpected WebSocket opcode');
  const size = header === 2 ? length : header === 4 ? buf.readUInt16BE(2) : Number(buf.readBigUInt64BE(2));
  if (opcode >= 9 && buf.length < header + size) return null;
  return { header, opcode, size, final: !!(buf[0] & 128) };
}

// Keep partial payloads as slices. A thread response can span many socket reads.
export async function* messages(socket) {
  let buf = Buffer.alloc(0), parts = [], remaining = 0, final;
  for await (const chunk of socket) {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    while (buf.length) {
      if (!remaining) {
        const frame = frameHeader(buf);
        if (!frame) break;
        if (frame.opcode === 8) return;
        buf = buf.subarray(frame.header);
        if (frame.opcode >= 9) {
          if (frame.opcode === 9) writeFrame(socket, buf.subarray(0, frame.size), 10);
          buf = buf.subarray(frame.size);
          continue;
        }
        remaining = frame.size;
        final = frame.final;
      }
      const payload = buf.subarray(0, remaining);
      parts.push(payload);
      remaining -= payload.length;
      buf = buf.subarray(payload.length);
      if (final && !remaining) {
        yield parts.length === 1 ? parts[0] : Buffer.concat(parts);
        parts = [];
      }
    }
  }
}
