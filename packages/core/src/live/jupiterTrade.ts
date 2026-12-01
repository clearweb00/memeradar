/**
 * Jupiter Swap API V2 for LIVE execution: GET /order (with taker) and POST /execute.
 * Docs: https://developers.jup.ag/docs/swap/order-and-execute
 *
 * Only the Metis router is allowed (excludeRouters=jupiterz,dflow,okx): its
 * transactions use the Jupiter v6 program, which the TxInspector understands.
 * RFQ (JupiterZ) would need a second signer, DFlow/OKX use other programs.
 */
import { z } from 'zod';
import { request, type FetchFn } from '../infra/http.js';
import { Priority, RateLimiter } from '../infra/rateLimiter.js';

export const LIVE_EXCLUDED_ROUTERS = 'jupiterz,dflow,okx';

const OrderSchema = z.looseObject({
  requestId: z.string(),
  transaction: z.string().nullable(),
  inAmount: z.string().optional(),
  outAmount: z.string(),
  otherAmountThreshold: z.string(),
  feeBps: z.number().nullable().optional(),
  priceImpact: z.number().nullable().optional(),
  router: z.string().nullable().optional(),
  lastValidBlockHeight: z.union([z.string(), z.number()]).nullable().optional(),
  prioritizationFeeLamports: z.number().nullable().optional(),
  signatureFeeLamports: z.number().nullable().optional(),
  rentFeeLamports: z.number().nullable().optional(),
  gasless: z.boolean().nullable().optional(),
  errorCode: z.number().nullable().optional(),
  errorMessage: z.string().nullable().optional(),
});
export type JupiterOrder = z.infer<typeof OrderSchema>;

const ExecuteSchema = z.looseObject({
  status: z.enum(['Success', 'Failed']),
  signature: z.string().optional(),
  slot: z.union([z.string(), z.number()]).optional(),
  code: z.number().optional(),
  error: z.string().optional(),
  totalInputAmount: z.string().optional(),
  totalOutputAmount: z.string().optional(),
  inputAmountResult: z.string().optional(),
  outputAmountResult: z.string().optional(),
});
export type JupiterExecuteResult = z.infer<typeof ExecuteSchema>;

export class OrderUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OrderUnavailableError';
  }
}

export class JupiterTradeClient {
  /** /execute has its own bucket (Free: 50 RPS); we stay far below. */
  private readonly executeLimiter = new RateLimiter('jupiter-execute', 30, 60_000);

  constructor(
    private readonly opts: {
      baseUrl: string;
      getApiKey: () => string | undefined;
      mainLimiter: RateLimiter;
      fetchFn?: FetchFn;
    },
  ) {}

  private headers(json = false): Record<string, string> {
    const key = this.opts.getApiKey();
    return { accept: 'application/json', ...(json ? { 'content-type': 'application/json' } : {}), ...(key ? { 'x-api-key': key } : {}) };
  }

  async order(p: { inputMint: string; outputMint: string; amount: bigint; taker: string; slippageBps: number; priority: Priority }): Promise<JupiterOrder> {
    const url =
      `${this.opts.baseUrl}/swap/v2/order?inputMint=${p.inputMint}&outputMint=${p.outputMint}&amount=${p.amount.toString()}` +
      `&taker=${p.taker}&slippageBps=${p.slippageBps}&excludeRouters=${LIVE_EXCLUDED_ROUTERS}`;
    const res = await request({
      upstream: 'jupiter-order',
      url,
      schema: OrderSchema,
      init: { headers: this.headers() },
      limiter: this.opts.mainLimiter,
      priority: p.priority,
      retries: 1,
      ...(this.opts.fetchFn ? { fetchFn: this.opts.fetchFn } : {}),
    });
    if (res.errorCode || !res.transaction) throw new OrderUnavailableError(res.errorMessage ?? 'Jupiter: keine Transaktion (keine Route?)');
    if (res.gasless) throw new OrderUnavailableError('Gasless-Order nicht unterstützt');
    return res;
  }

  /** Never retried automatically: a lost response is resolved via the signature on-chain. */
  async execute(signedTransaction: string, requestId: string, lastValidBlockHeight: string | null): Promise<JupiterExecuteResult> {
    return request({
      upstream: 'jupiter-execute',
      url: `${this.opts.baseUrl}/swap/v2/execute`,
      schema: ExecuteSchema,
      init: {
        method: 'POST',
        headers: this.headers(true),
        body: JSON.stringify({ signedTransaction, requestId, ...(lastValidBlockHeight ? { lastValidBlockHeight } : {}) }),
      },
      limiter: this.executeLimiter,
      priority: Priority.Exit,
      retries: 0,
      timeoutMs: 60_000,
      ...(this.opts.fetchFn ? { fetchFn: this.opts.fetchFn } : {}),
    });
  }
}
