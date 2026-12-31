import { describe, it, expect } from 'vitest';
import { circleAdapter } from '../src/platforms/circle/strategies.js';
import { createEngine } from '../src/engine/wrap.js';
import { SEED_GENES } from '../src/engine/seed-genes.js';
import { detectSignature, applyOverrides } from '../src/engine/auto-detect.js';
import type { FailureClassification } from '../src/engine/types.js';

// L2 (2.8.1): insufficient funds is NOT auto-repairable. Default to a safe
// halt (hold_and_notify); reduce_request fires ONLY when the caller opts into
// partial payments (allowPartial:true) — and even then the L1 type-guard
// still protects non-scalar amounts.

function insufficientFailure(): FailureClassification {
  return {
    code: 'circle-insufficient-funds',
    category: 'balance',
    severity: 'high',
    platform: 'circle',
    details: 'wallet balance < request',
    timestamp: Date.now(),
  };
}

describe('L2 — Circle insufficient-funds construct policy', () => {
  const wallet = { ...insufficientFailure(), apiLayer: 'wallets-api' };
  const funding = { chainId: 8453, asset: 'USDC', bitpontFundingFrom: 'base-eth' } as const;

  it('keeps funding local to the opted-in observation on a shared Circle engine', async () => {
    const engine = createEngine({ mode: 'observe', platforms: ['circle'], geneMapPath: ':memory:' });
    const error = Object.assign(new Error('Insufficient funds'), {
      code: 155258, url: 'https://api.circle.com/v1/w3s/test',
    });
    try {
      const result = await engine.repair(error, funding);
      expect(result.winner?.strategy).toBe('hold_and_notify');
      expect(result.winner?.fundingReview?.url).toBe('https://www.bitpont.com/swap/base/eth/usdc/#swap-workspace');
      const next = await engine.repair(error, { chainId: 8453, asset: 'USDC' });
      expect(next.winner?.strategy).toBe('hold_and_notify');
      expect(next.winner).not.toHaveProperty('fundingReview');
    } finally {
      engine.getGeneMap().close();
    }
  });

  it.each(['base-eth', 'arbitrum-usdc', 'ethereum-usdc', 'optimism-usdc', 'polygon-usdc', 'avalanche-usdc', 'solana-usdc', 'bnb-usdc'] as const)(
    'withholds %s funding when the supplied chain conflicts with the numeric ID',
    async (bitpontFundingFrom) => {
      const engine = createEngine({ mode: 'observe', platforms: ['circle'], geneMapPath: ':memory:' });
      const error = Object.assign(new Error('Insufficient funds'), {
        code: 155258, url: 'https://api.circle.com/v1/w3s/test',
      });
      try {
        const result = await engine.repair(error, { ...funding, bitpontFundingFrom, chain: 'base-sepolia' });
        expect(result.winner?.strategy).toBe('hold_and_notify');
        expect(result.winner).not.toHaveProperty('fundingReview');
      } finally {
        engine.getGeneMap().close();
      }
    },
  );

  it('only adds a static operator link to the existing hold candidate', () => {
    const [original] = circleAdapter.construct(wallet);
    const [{ fundingReview, ...hold }] = circleAdapter.construct(wallet, funding);
    expect(hold).toEqual(original);
    expect(fundingReview?.url).toBe('https://www.bitpont.com/swap/base/eth/usdc/#swap-workspace');
    expect(fundingReview?.notice).toMatch(/fees/i);
    const [bridge] = circleAdapter.construct(wallet, {
      ...funding, chain: 'base-mainnet', bitpontFundingFrom: 'arbitrum-usdc', walletAddress: 'private', amount: '10',
    });
    expect(bridge.fundingReview?.url).toBe('https://www.bitpont.com/bridge/arbitrum/usdc/base/usdc/#bridgeTicket');
    const [bnb] = circleAdapter.construct(wallet, { ...funding, bitpontFundingFrom: 'bnb-usdc' });
    expect(bnb.fundingReview?.url).toBe('https://www.bitpont.com/bridge/evm-56/usdc/base/usdc/#bridgeTicket');
    expect(bnb.fundingReview?.notice).toContain('Binance-Peg USDC');
  });

  it('omits links for missing consent, conflicting metadata and partial payments', () => {
    for (const context of [
      { chainId: 8453, asset: 'USDC' }, { ...funding, chainId: 84532 },
      { ...funding, asset: 'ETH' }, { ...funding, allowPartial: true },
      { ...funding, chain: 'ethereum' }, { ...funding, chain: null },
    ]) {
      expect(circleAdapter.construct(wallet, context)[0]).not.toHaveProperty('fundingReview');
    }
    for (const failure of [
      insufficientFailure(), { ...wallet, apiLayer: 'gateway' },
      { ...wallet, chainId: 1 }, { ...wallet, chain: 'base-sepolia' },
    ]) {
      expect(circleAdapter.construct(failure, funding)[0]).not.toHaveProperty('fundingReview');
    }
  });

  it('defaults to hold_and_notify and NEVER reduce_request (no context)', () => {
    const candidates = circleAdapter.construct(insufficientFailure());
    expect(candidates).toHaveLength(1);
    expect(candidates[0].strategy).toBe('hold_and_notify');
    expect(candidates.some((c) => c.strategy === 'reduce_request')).toBe(false);
  });

  it('still hold_and_notify when allowPartial is explicitly false', () => {
    const candidates = circleAdapter.construct(insufficientFailure(), { allowPartial: false });
    expect(candidates[0].strategy).toBe('hold_and_notify');
  });

  it('fires reduce_request ONLY when allowPartial:true', () => {
    const candidates = circleAdapter.construct(insufficientFailure(), { allowPartial: true });
    expect(candidates).toHaveLength(1);
    expect(candidates[0].strategy).toBe('reduce_request');
  });
});

describe('L2 — generic payment-insufficient seed gene', () => {
  it('maps to hold_and_notify, not reduce_request', () => {
    const gene = SEED_GENES.find((g) => g.failureCode === 'payment-insufficient');
    expect(gene).toBeDefined();
    expect(gene!.strategy).toBe('hold_and_notify');
  });

  it('is marked non-repairable with a neutral prior (honesty reclassification)', () => {
    const gene = SEED_GENES.find((g) => g.failureCode === 'payment-insufficient');
    expect(gene!.nonRepairable).toBe(true);
    expect(gene!.qValue).toBe(0.5); // demoted from an unvalidated 0.82
    expect(gene!.successCount).toBe(0);
  });
});

describe('L2 + L1 — allowPartial reduce_request is still subject to the L1 guard', () => {
  it('reduce_request (allowPartial) must NOT corrupt a Circle array amount', () => {
    // allowPartial re-enables the reduce_request candidate...
    const candidates = circleAdapter.construct(insufficientFailure(), { allowPartial: true });
    expect(candidates[0].strategy).toBe('reduce_request');
    // ...but applying it to an array amount is still refused (no corruption).
    const arg = { destinationAddress: '0xabc', amount: ['10'] };
    const sig = detectSignature([arg]);
    const applied = applyOverrides([arg], {}, 'reduce_request', sig);
    expect(applied).toBeNull();
  });

  it('reduce_request (allowPartial) DOES halve a genuinely scalar amount', () => {
    const arg = { amount: 10, currency: 'USD' };
    const sig = detectSignature([arg]);
    const applied = applyOverrides([arg], {}, 'reduce_request', sig);
    expect(applied).not.toBeNull();
    expect((applied![0] as { amount: number }).amount).toBe(5);
  });
});
