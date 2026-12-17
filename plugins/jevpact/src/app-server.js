import { randomUUID } from 'node:crypto';
import { readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { connect, messages, writeFrame } from './app-server-socket.mjs';

export class CodexError extends Error {
  constructor(code, message = code, { ambiguous = false } = {}) {
    super(message);
    this.name = 'CodexError';
    this.code = code;
    this.ambiguous = ambiguous;
  }
}

// A profile can have both servers. Each connection owns its pending requests
// and gets a new identity on reconnect so stale receipts cannot be reused.
export class AppServer {
  constructor(home, timeoutMs, kind) {
    this.home = home;
    this.timeoutMs = timeoutMs;
    this.kind = kind;
    this.connecting = null;
    this.pending = new Map();
    this.socket = null;
    this.ownerId = null;
    this.closed = false;
  }

  async endpoints() {
    if (this.kind === 'daemon') return [path.join(this.home, 'app-server-control', 'app-server-control.sock')];
    const dir = path.join(this.home, 'codex-app-link');
    let names;
    try { names = await readdir(dir); }
    catch (e) { if (e.code === 'ENOENT') return []; throw e; }
    return names.filter(name => /^desktop-\d+\.sock$/.test(name)).map(name => path.join(dir, name));
  }

  async connect() {
    if (this.closed) throw new CodexError('closed');
    if (this.ownerId) return true;
    this.connecting ??= this.open().finally(() => { this.connecting = null; });
    return this.connecting;
  }

  async open() {
    for (const endpoint of await this.endpoints()) {
      let socket;
      try { socket = await connect(endpoint, this.timeoutMs); }
      catch (e) {
        if (['ENOENT', 'ECONNREFUSED'].includes(e.code)) continue;
        throw new CodexError('connection-error');
      }
      if (this.closed) { socket.destroy(); throw new CodexError('closed'); }
      return this.initialize(socket);
    }
    return false;
  }

  async initialize(socket) {
    this.socket = socket;
    this.read(socket);
    try {
      const result = await this.request('initialize', { clientInfo: { name: 'jevpact', version: '0.1.0' } });
      if (!result?.codexHome || await realpath(result.codexHome) !== await realpath(this.home)) {
        throw new CodexError(this.kind === 'daemon' ? 'wrong-daemon-home' : 'wrong-desktop-home');
      }
      if (socket !== this.socket) throw new CodexError('disconnected');
      writeFrame(socket, Buffer.from(JSON.stringify({ method: 'initialized' })));
      this.ownerId = this.kind + ':' + randomUUID();
      return true;
    } catch (e) { this.disconnect(socket); throw e; }
  }

  async read(socket) {
    try {
      for await (const body of messages(socket)) {
        if (this.socket !== socket) return;
        const message = JSON.parse(body);
        const pending = this.pending.get(message.id);
        if (!pending || message.method) continue;
        if (message.error) pending.fail('request-failed');
        else pending.done(message.result);
      }
    } catch { /* The controller records only a bounded transport error. */ }
    finally { this.disconnect(socket); }
  }

  disconnect(socket) {
    if (!socket || this.socket !== socket) return;
    this.socket = null;
    this.ownerId = null;
    socket.destroy();
    for (const p of this.pending.values()) p.fail('disconnected');
  }

  request(method, params, mutation = false) {
    if (!this.socket?.writable) throw new CodexError('not-connected');
    const id = randomUUID();
    const body = Buffer.from(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => {
      const clear = () => { clearTimeout(timer); this.pending.delete(id); };
      const fail = code => { clear(); reject(new CodexError(code, undefined, { ambiguous: mutation })); };
      const timer = setTimeout(() => fail('request-timeout'), this.timeoutMs);
      this.pending.set(id, { fail, done: result => { clear(); resolve(result); } });
      try { writeFrame(this.socket, body); } catch { fail('connection-error'); }
    });
  }

  async owner(threadId) {
    if (!await this.connect()) return null;
    const owner = this.ownerId;
    for (let cursor = null; ;) {
      const page = await this.request('thread/loaded/list', cursor ? { cursor } : {});
      if (!owner || this.ownerId !== owner) throw new CodexError('disconnected');
      if (page.data.includes(threadId)) return owner;
      if (!page.nextCursor) return null;
      cursor = page.nextCursor;
    }
  }

  async dispatch(state, method, params, isCurrent) {
    const { threadId, ownerClientId, lastTurnId } = state;
    if (ownerClientId !== this.ownerId) throw new CodexError('disconnected');
    const page = await this.request('thread/turns/list', { threadId, limit: 1, sortDirection: 'desc' });
    const turn = page.data?.[0];
    if (!turn || turn.id !== lastTurnId) throw new CodexError('stale-turn');
    if (method === 'turn/steer') {
      if (turn.status !== 'inProgress') throw new CodexError('thread-not-active');
    } else if (turn.status !== 'completed') throw new CodexError('thread-not-idle');
    if (ownerClientId !== this.ownerId) throw new CodexError('disconnected');
    if (isCurrent && isCurrent() !== true) throw new CodexError('stale-action');
    return this.request(method, { threadId, ...params }, true);
  }

  close() {
    this.closed = true;
    this.disconnect(this.socket);
  }
}
