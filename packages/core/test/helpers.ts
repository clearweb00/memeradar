import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';

export const fixture = (name: string): string =>
  readFileSync(fileURLToPath(new URL(`../../../fixtures/api/${name}`, import.meta.url)), 'utf8');

export type RpcHandler = (method: string, params: unknown[]) => { result?: unknown; error?: { code: number; message: string }; status?: number };

/** Minimal JSON-RPC server on 127.0.0.1 for tests. */
export async function startMockRpc(handler: RpcHandler): Promise<{ url: string; calls: string[]; close: () => Promise<void> }> {
  const calls: string[] = [];
  const server: Server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const payload = JSON.parse(body) as { id: unknown; method: string; params: unknown[] };
      calls.push(payload.method);
      const out = handler(payload.method, payload.params ?? []);
      if (out.status && out.status !== 200) {
        res.writeHead(out.status).end('error');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id, ...(out.error ? { error: out.error } : { result: out.result }) }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    calls,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

export function parsedTokenAccount(mint: string, amount: string, decimals: number, program = 'spl-token') {
  return {
    pubkey: 'Acc1111111111111111111111111111111111111111',
    account: {
      data: {
        parsed: {
          info: {
            isNative: false,
            mint,
            owner: '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM',
            state: 'initialized',
            tokenAmount: { amount, decimals, uiAmount: Number(amount) / 10 ** decimals, uiAmountString: '' },
          },
          type: 'account',
        },
        program,
        space: 165,
      },
      executable: false,
      lamports: 2039280,
      owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
      rentEpoch: 0,
      space: 165,
    },
  };
}
