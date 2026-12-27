import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';

const __dirname = dirname(fileURLToPath(import.meta.url));
const serverEntry = resolve(__dirname, '../dist/server.js');

async function waitForHealth(port: number): Promise<void> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      if (res.ok && (await res.text()) === 'ok') {
        return;
      }
    } catch {
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  throw new Error('Signaling server did not become healthy in time');
}

function nextJsonMessage(ws: WebSocket): Promise<Record<string, unknown>> {
  return new Promise((resolveMsg, rejectMsg) => {
    const timer = setTimeout(() => rejectMsg(new Error('Timed out waiting for WS message')), 3000);
    ws.once('message', (raw) => {
      clearTimeout(timer);
      resolveMsg(JSON.parse(raw.toString()) as Record<string, unknown>);
    });
  });
}

test('signaling server health, origin allowlist, room/signal relay, peer-left, and max peers', async () => {
  const port = 20000 + Math.floor(Math.random() * 10000);
  const child = spawn(process.execPath, [serverEntry], {
    env: {
      ...process.env,
      PORT: String(port),
      MAX_PEERS_PER_ROOM: '2',
      ALLOWED_ORIGINS: 'http://allowed.test',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    await waitForHealth(port);

    const evilClosed = await new Promise<number>((resolveClose) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { Origin: 'http://evil.test' } });
      ws.on('close', (code) => resolveClose(code));
    });
    assert.equal(evilClosed, 1008);

    const wsA = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { Origin: 'http://allowed.test' } });
    await new Promise<void>((r) => wsA.once('open', () => r()));
    const msgA1 = nextJsonMessage(wsA);
    wsA.send(JSON.stringify({ type: 'join-room', roomId: 'room-1', peerId: 'peer-a' }));
    assert.deepEqual(await msgA1, { type: 'room-peers', roomId: 'room-1', peers: [] });

    const wsB = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { Origin: 'http://allowed.test' } });
    await new Promise<void>((r) => wsB.once('open', () => r()));
    const msgAJoined = nextJsonMessage(wsA);
    const msgBPeers = nextJsonMessage(wsB);
    wsB.send(JSON.stringify({ type: 'join-room', roomId: 'room-1', peerId: 'peer-b' }));
    assert.deepEqual(await msgBPeers, { type: 'room-peers', roomId: 'room-1', peers: ['peer-a'] });
    assert.deepEqual(await msgAJoined, { type: 'peer-joined', roomId: 'room-1', peerId: 'peer-b' });

    const msgBSignal = nextJsonMessage(wsB);
    wsA.send(JSON.stringify({ type: 'signal', to: 'peer-b', from: 'peer-a', data: { sdp: { type: 'offer', sdp: 'v=0' } } }));
    const sig = await msgBSignal;
    assert.equal(sig.type, 'signal');
    assert.equal(sig.from, 'peer-a');

    const wsC = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { Origin: 'http://allowed.test' } });
    await new Promise<void>((r) => wsC.once('open', () => r()));
    const cClosed = new Promise<number>((resolveClose) => wsC.once('close', (code) => resolveClose(code)));
    wsC.send(JSON.stringify({ type: 'join-room', roomId: 'room-1', peerId: 'peer-c' }));
    assert.equal(await cClosed, 1013);

    const msgALeft = nextJsonMessage(wsA);
    wsB.close();
    assert.deepEqual(await msgALeft, { type: 'peer-left', roomId: 'room-1', peerId: 'peer-b' });

    wsA.close();
  } finally {
    child.kill('SIGTERM');
  }
});

test('signaling server enforces configurable per-connection and per-IP rate limits', async () => {
  const port = 20000 + Math.floor(Math.random() * 10000);
  const child = spawn(process.execPath, [serverEntry], {
    env: {
      ...process.env,
      PORT: String(port),
      RATE_LIMIT_WINDOW_MS: '5000',
      RATE_LIMIT_MAX_MSGS: '3',
      RATE_LIMIT_IP_MAX_MSGS: '5',
      MAX_CONNS_PER_IP: '2',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    await waitForHealth(port);

    // 1. Per-IP concurrent connection cap (MAX_CONNS_PER_IP = 2)
    const ws1 = new WebSocket(`ws://127.0.0.1:${port}`);
    await new Promise<void>((r) => ws1.once('open', () => r()));
    const ws2 = new WebSocket(`ws://127.0.0.1:${port}`);
    await new Promise<void>((r) => ws2.once('open', () => r()));

    const thirdClosed = await new Promise<number>((resolveClose) => {
      const ws3 = new WebSocket(`ws://127.0.0.1:${port}`);
      ws3.on('close', (code) => resolveClose(code));
    });
    assert.equal(thirdClosed, 1008);

    // Closing ws2 frees a slot for a new connection
    await new Promise<void>((r) => {
      ws2.once('close', () => r());
      ws2.close();
    });

    // 2. Per-connection message rate limit (RATE_LIMIT_MAX_MSGS = 3 -> 4th message closes with 1008)
    const ws1Closed = new Promise<number>((resolveClose) => ws1.once('close', (code) => resolveClose(code)));
    for (let i = 0; i < 4; i += 1) {
      ws1.send(JSON.stringify({ type: 'noop' }));
    }
    assert.equal(await ws1Closed, 1008);

    // 3. Per-IP message rate limit across connections (3 accepted on ws1; 3rd msg on ws4 hits 6 > 5 -> 1008)
    const ws4 = new WebSocket(`ws://127.0.0.1:${port}`);
    await new Promise<void>((r) => ws4.once('open', () => r()));
    const ws4Closed = new Promise<number>((resolveClose, rejectClose) => {
      const timer = setTimeout(() => rejectClose(new Error('Timed out waiting for ws4 close')), 3000);
      ws4.once('close', (code) => {
        clearTimeout(timer);
        resolveClose(code);
      });
    });
    ws4.send(JSON.stringify({ type: 'noop' }));
    ws4.send(JSON.stringify({ type: 'noop' }));
    ws4.send(JSON.stringify({ type: 'noop' }));
    assert.equal(await ws4Closed, 1008);
  } finally {
    child.kill('SIGTERM');
  }
});
