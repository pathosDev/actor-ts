/**
 * Smoke case: cluster TLS material rotates without a restart (#1172).
 *
 * `TcpTransport.reloadTls` is implemented three ways, one per runtime: Node
 * swaps the TLS server's secure context in place, Bun and Deno listen again on
 * the same port because neither can swap a listening socket's certificate.
 * Only a run on each runtime proves its own path, so this case starts a TLS
 * transport on the `first` rotation fixture, opens a connection, rotates to
 * `second`, and checks that a new handshake presents `second` while the
 * connection opened before it is still open.
 */
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { connect } from 'node:tls';

export const name = 'cluster tls rotation';
export const description = 'a TLS cluster transport serves new handshakes with rotated material and keeps an open connection';

const FIXTURES = new URL('../../fixtures/tls-rotation/', import.meta.url);
const HOST = '127.0.0.1';

export async function run({ actorTs, loadEntry }) {
  const { NoopLogger } = actorTs;
  const { NodeAddress, TcpTransport } = await loadEntry('cluster');
  const read = (file) => readFile(new URL(file, FIXTURES), 'utf8');
  const ca = await read('rotation-ca.pem');
  const material = async (leaf) => ({
    cert: await read(`${leaf}-cert.pem`),
    key: await read(`${leaf}-key.pem`),
    ca,
    serverName: 'localhost',
    requestClientCert: false,
  });

  const port = await new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, HOST, () => {
      const { port: free } = probe.address();
      probe.close((error) => (error ? reject(error) : resolve(free)));
    });
  });

  const sockets = [];
  const presented = () =>
    new Promise((resolve, reject) => {
      const socket = connect({ host: HOST, port, ca, servername: 'localhost' }, () => {
        resolve({ name: String(socket.getPeerCertificate().subject?.CN), socket });
      });
      sockets.push(socket);
      socket.once('error', reject);
    });

  const transport = new TcpTransport(new NodeAddress('smoke-rotation', HOST, port, 'run-1'), new NoopLogger(), {
    tls: await material('first'),
    bindHost: HOST,
    bindPort: port,
  });
  await transport.start();
  try {
    const before = await presented();
    if (before.name !== 'first') throw new Error(`expected the first certificate, got ${before.name}`);
    let closedEarly = false;
    before.socket.once('close', () => {
      closedEarly = true;
    });

    await transport.reloadTls(await material('second'));

    const after = await presented();
    if (after.name !== 'second') throw new Error(`a handshake after the reload presented ${after.name}, not second`);
    if (closedEarly || !before.socket.writable) throw new Error('the connection opened before the reload was closed by it');
  } finally {
    for (const socket of sockets) socket.destroy();
    await transport.shutdown();
  }
}
