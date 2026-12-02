import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as v6 from '@stacks/transactions';
import * as v7 from 'stacks-tx-v7';
import { CONFIG } from '../src/config';
import { broadcastLiquidity, buildAddLiquidityCall, buildWithdrawLiquidityCall, poolRef, type WithdrawPosition } from '../src/liquidity';
import { buildSwapCall } from '../src/swap';
import { signAndBroadcast, submitWithConfirmation } from '../src/wallet';

interface CallOptions {
  contractAddress: string;
  contractName: string;
  functionName: string;
  functionArgs: unknown[];
  postConditions: unknown[];
  postConditionMode: unknown;
  nonce: number | bigint;
  fee: bigint;
}

interface SignedCall {
  wallTimeMs: number;
  options: CallOptions;
  deadline: number;
}

interface PollScenario {
  confirmationAttempt: number;
  confirmationDelayMs?: number;
  chainOffsetMs?: number;
  lookupFailures?: number;
  statusUnavailable?: boolean;
  originalDroppedOnReplacement?: boolean;
  originalConfirmsDuringReplacement?: boolean;
}

const START = Date.UTC(2026, 11, 2, 12);
const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const NONCE = 31;
const BASE_FEE = 50_000n;
const originalConfig = { ...CONFIG };
const deadlineAt = (wallTimeMs: number) => Math.floor(wallTimeMs / 1000) + CONFIG.TX_DEADLINE_SECONDS;
const txId = (attempt: number) => attempt.toString(16).padStart(64, '0');

let signedCalls: SignedCall[];
let mempool: Map<string, SignedCall>;
let observedTerminalIds: string[];
let observedBlockSeconds: number[];
let failedLookupIds: string[];
let droppedOriginalLookups: number;
let scenario: PollScenario;

function recordSign(options: CallOptions) {
  const { contractAddress, contractName, functionName, functionArgs, postConditions, postConditionMode, nonce, fee } = options;
  const optionalDeadline = functionArgs[functionArgs.length - 1] as { value: { value: bigint } };
  const call = {
    wallTimeMs: Date.now(),
    options: structuredClone({ contractAddress, contractName, functionName, functionArgs, postConditions, postConditionMode, nonce, fee }),
    deadline: Number(optionalDeadline.value.value),
  };
  signedCalls.push(call);
  return call;
}

function recordBroadcast(call: SignedCall) {
  const attempt = signedCalls.length;
  if (attempt === 2 && scenario.originalConfirmsDuringReplacement) {
    return { error: 'mocked replacement rejected after the original confirmed' };
  }
  const txid = txId(attempt);
  mempool.set(txid, call);
  return { txid };
}

vi.mock('@stacks/transactions', async (original) => ({
  ...(await original<typeof v6>()),
  makeContractCall: async (options: CallOptions) => recordSign(options),
  broadcastTransaction: async (call: SignedCall) => recordBroadcast(call),
}));

vi.mock('stacks-tx-v7', async (original) => ({
  ...(await original<typeof v7>()),
  makeContractCall: async (options: CallOptions) => recordSign(options),
  broadcastTransaction: async ({ transaction }: { transaction: SignedCall }) => recordBroadcast(transaction),
}));

vi.mock('../src/stacks', async (original) => ({
  ...(await original<typeof import('../src/stacks')>()),
  fetchJson: async (url: string) => {
    const id = url.match(/\/extended\/v1\/tx\/0x([a-f0-9]{64})$/)?.[1];
    const call = id && mempool.get(id);
    if (!id || !call) throw new Error(`Unexpected mocked status lookup: ${url}`);
    vi.setSystemTime(Date.now() + 12_000);
    if (scenario.statusUnavailable || (signedCalls.length === 2 && failedLookupIds.length < (scenario.lookupFailures ?? 0))) {
      failedLookupIds.push(id);
      throw new Error('mocked status endpoint unavailable');
    }

    const attempt = Number.parseInt(id, 16);
    if (attempt === 1 && signedCalls.length >= 2 && scenario.originalDroppedOnReplacement) {
      droppedOriginalLookups++;
      return { tx_status: 'dropped_replace_by_fee' };
    }
    const originalWon = scenario.originalConfirmsDuringReplacement && signedCalls.length === 2 && attempt === 1;
    const candidateMined = attempt === scenario.confirmationAttempt &&
      Date.now() >= call.wallTimeMs + (scenario.confirmationDelayMs ?? 0);
    if (!originalWon && !candidateMined) return { tx_status: 'pending' };

    // In the race scenario the original reached its block before the status endpoint noticed.
    const blockWallTime = originalWon ? call.wallTimeMs + 95_000 : Date.now();
    const blockTimeSeconds = Math.floor((blockWallTime + (scenario.chainOffsetMs ?? 0)) / 1000);
    observedTerminalIds.push(id);
    observedBlockSeconds.push(blockTimeSeconds);
    return { tx_status: blockTimeSeconds <= call.deadline ? 'success' : 'abort_by_response' };
  },
}));

const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);

function add(fee: bigint) {
  return broadcastLiquidity(buildAddLiquidityCall(pool(), [{
    binId: 500, offset: 0, xAmount: 10_000n, yAmount: 20_000n,
    minDlp: 500n, maxXFee: 10n, maxYFee: 20n,
  }], SIGNER, {
    deadline: deadlineAt(START), activeBinTolerance: { expectedSignedBinId: 0, maxDeviation: 2 },
  }), { address: SIGNER, nonce: NONCE, fee });
}

function swap(fee: bigint) {
  const call = buildSwapCall({
    poolContract: POOL, xToken: CONFIG.BASE_TOKEN_CONTRACT, yToken: CONFIG.QUOTE_TOKEN_CONTRACT,
    amountIn: 10_000n, minReceived: 9_500n, xForY: true, maxSteps: 10, deadline: deadlineAt(START),
  }, SIGNER);
  return signAndBroadcast(call, { address: SIGNER, nonce: NONCE, fee });
}

function withdraw(bins: number) {
  return (fee: bigint) => broadcastLiquidity(buildWithdrawLiquidityCall(pool(),
    Array.from({ length: bins }, (_, i) => ({
      binId: 480 + i, amount: 1_000n + BigInt(i), minX: 100n + BigInt(i), minY: 200n + BigInt(i),
    })), SIGNER, { deadline: deadlineAt(START) }), { address: SIGNER, nonce: NONCE, fee });
}

function expectUnchangedIntent(fees: bigint[]) {
  expect(signedCalls.map(({ options }) => options.fee)).toEqual(fees);
  const [first] = signedCalls;
  for (const { wallTimeMs, options, deadline } of signedCalls) {
    expect(deadline).toBe(deadlineAt(wallTimeMs));
    expect(BigInt(options.nonce)).toBe(BigInt(NONCE));
    expect(options.fee).toBeLessThanOrEqual(BigInt(CONFIG.MAX_TX_FEE_USTX));
    expect(options.functionArgs.slice(0, -1)).toEqual(first.options.functionArgs.slice(0, -1));
    expect(options.postConditions).toEqual(first.options.postConditions);
    expect(options.postConditionMode).toBe(first.options.postConditionMode);
    expect(options.functionName).toBe(first.options.functionName);
    expect([options.contractAddress, options.contractName]).toEqual([
      first.options.contractAddress, first.options.contractName,
    ]);
  }
}

beforeEach(() => {
  signedCalls = [];
  mempool = new Map();
  observedTerminalIds = [];
  observedBlockSeconds = [];
  failedLookupIds = [];
  droppedOriginalLookups = 0;
  scenario = { confirmationAttempt: 4 };
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(START);
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('Network is prohibited in this suite'); }));
  Object.assign(CONFIG, {
    SIGNER_KEY: 'unused-test-placeholder', TX_DEADLINE_SECONDS: 120,
    TX_CONFIRMATION_TIMEOUT_MS: 120_000, TX_POLL_INTERVAL_MS: 1,
    TX_MAX_FEE_BUMPS: 3, TX_FEE_BUMP_MULTIPLIER: 1.5, MAX_TX_FEE_USTX: 150_000,
  });
});

afterEach(() => {
  expect(fetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  Object.assign(CONFIG, originalConfig);
});

describe('router deadlines on an offline simulated chain', () => {
  it.each([
    { name: 'add liquidity', send: add, confirmationDelayMs: 0 },
    { name: 'swap', send: swap, confirmationDelayMs: 0 },
    { name: 'three-bin withdrawal', send: withdraw(3), confirmationDelayMs: 0 },
    { name: 'thirty-bin withdrawal', send: withdraw(30), confirmationDelayMs: 95_000 },
  ])('keeps all four signatures valid for $name', async ({ name, send, confirmationDelayMs }) => {
    scenario.confirmationDelayMs = confirmationDelayMs;
    // For the large call, model a block arriving late in the replacement's window.
    const result = await submitWithConfirmation(send, BASE_FEE, name);
    expect(result).toEqual({ ok: true, txId: `0x${txId(4)}`, status: 'success', fee: 150_000n, bumps: 3 });
    expectUnchangedIntent([50_000n, 75_000n, 112_500n, 150_000n]);
    expect(observedTerminalIds).toEqual([txId(4)]);
  });

  it('returns the original once when it confirms while a replacement is rejected', async () => {
    scenario.originalConfirmsDuringReplacement = true;
    const result = await submitWithConfirmation(add, BASE_FEE, 'confirmation race');
    expect(result).toMatchObject({ ok: true, txId: `0x${txId(1)}`, status: 'success', bumps: 1 });
    expectUnchangedIntent([50_000n, 75_000n]);
    expect(observedTerminalIds).toEqual([txId(1)]);
  });

  it('recovers from one failed lookup with the chain clock ahead by 25 seconds', async () => {
    scenario = { confirmationAttempt: 2, chainOffsetMs: 25_000, lookupFailures: 1 };
    const result = await submitWithConfirmation(swap, BASE_FEE, 'status failure and skew');
    expect(result).toMatchObject({ ok: true, txId: `0x${txId(2)}`, status: 'success', bumps: 1 });
    expect(failedLookupIds).toHaveLength(1);
    expectUnchangedIntent([50_000n, 75_000n]);
    expect(observedTerminalIds).toEqual([txId(2)]);
  });

  it('uses the last valid replacement then stops once the fee cap is exhausted', async () => {
    CONFIG.MAX_TX_FEE_USTX = 75_000;
    const result = await submitWithConfirmation(withdraw(30), BASE_FEE, 'fee cap');
    expect(result).toEqual({ ok: false, txId: `0x${txId(2)}`, status: 'timeout_max_fee', fee: 75_000n, bumps: 1 });
    expectUnchangedIntent([50_000n, 75_000n]);
    expect(observedTerminalIds).toEqual([]);
  });

  it.each([
    { bins: 1, ttl: 45, delayMs: 48_000, offsetMs: -3_000, margin: 0 },
    { bins: 36, ttl: 180, delayMs: 144_000, offsetMs: 23_000, margin: 13 },
  ])('refreshes a prepared $bins-bin withdrawal with a $ttl-second TTL', async ({ bins, ttl, delayMs, offsetMs, margin }) => {
    CONFIG.TX_DEADLINE_SECONDS = ttl;
    CONFIG.TX_CONFIRMATION_TIMEOUT_MS = 180_000;
    scenario = { confirmationAttempt: 4, confirmationDelayMs: delayMs, chainOffsetMs: offsetMs };
    const positions: WithdrawPosition[] = Array.from({ length: bins }, (_, index) => ({
      binId: 470 + index * 2,
      amount: 250_000n + 123n * BigInt(index),
      minX: index % 2 === 0 ? 100n + BigInt(index) : 0n,
      minY: index % 2 === 1 ? 200n + BigInt(index) : 0n,
    }));
    const prepared = buildWithdrawLiquidityCall(pool(), positions, SIGNER, { deadline: deadlineAt(START) });
    const originalArgs = structuredClone(prepared.functionArgs);
    const originalPostConditions = structuredClone(prepared.postConditions);
    vi.setSystemTime(START + 7_250);

    const result = await submitWithConfirmation(
      (fee) => broadcastLiquidity(prepared, { address: SIGNER, nonce: NONCE, fee }), BASE_FEE, 'prepared withdrawal',
    );

    expect(result).toEqual({ ok: true, txId: `0x${txId(4)}`, status: 'success', fee: 150_000n, bumps: 3 });
    expectUnchangedIntent([50_000n, 75_000n, 112_500n, 150_000n]);
    expect(signedCalls[0].deadline).toBe(Math.floor(START / 1000) + 7 + ttl);
    for (const { options } of signedCalls) {
      expect(options.functionArgs.slice(0, -1)).toEqual(originalArgs.slice(0, -1));
      expect(options.postConditions).toEqual(originalPostConditions);
      expect(options.postConditionMode).toBe(prepared.postConditionMode);
    }
    expect(prepared.functionArgs).toEqual(originalArgs);
    expect(prepared.postConditions).toEqual(originalPostConditions);
    expect(observedTerminalIds).toEqual([txId(4)]);
    expect(observedBlockSeconds).toEqual([signedCalls[3].deadline - margin]);
  });

  it('ignores a dropped original and resolves the replacement after three failed status lookups', async () => {
    scenario = { confirmationAttempt: 2, confirmationDelayMs: 72_000, lookupFailures: 3, originalDroppedOnReplacement: true };
    const result = await submitWithConfirmation(swap, BASE_FEE, 'dropped original and transient status failures');

    expect(result).toEqual({ ok: true, txId: `0x${txId(2)}`, status: 'success', fee: 75_000n, bumps: 1 });
    expectUnchangedIntent([50_000n, 75_000n]);
    expect(failedLookupIds).toHaveLength(3);
    expect(droppedOriginalLookups).toBe(1);
    expect(observedTerminalIds).toEqual([txId(2)]);
  });

  it('clips the next fee to an intermediate cap and stops without a fourth signature', async () => {
    CONFIG.MAX_TX_FEE_USTX = 95_000;
    const result = await submitWithConfirmation(add, BASE_FEE, 'intermediate fee cap');

    expect(result).toEqual({ ok: false, txId: `0x${txId(3)}`, status: 'timeout_max_fee', fee: 95_000n, bumps: 2 });
    expectUnchangedIntent([50_000n, 75_000n, 95_000n]);
    expect(observedTerminalIds).toEqual([]);
  });

  it('preserves a prepared Y-for-X swap across four signatures with a TTL longer than the wait windows', async () => {
    CONFIG.TX_DEADLINE_SECONDS = 540;
    const prepared = buildSwapCall({
      poolContract: POOL,
      xToken: CONFIG.BASE_TOKEN_CONTRACT,
      yToken: CONFIG.QUOTE_TOKEN_CONTRACT,
      amountIn: 23_500n,
      minReceived: 8_250n,
      xForY: false,
      maxSteps: 7,
      deadline: deadlineAt(START),
    }, SIGNER);
    const preparedArgs = structuredClone(prepared.functionArgs);
    const preparedPostConditions = structuredClone(prepared.postConditions);

    const result = await submitWithConfirmation(
      (fee) => signAndBroadcast(prepared, { address: SIGNER, nonce: NONCE, fee }), BASE_FEE, 'Y-for-X swap',
    );

    expect(result).toEqual({ ok: true, txId: `0x${txId(4)}`, status: 'success', fee: 150_000n, bumps: 3 });
    expect(observedTerminalIds).toEqual([txId(4)]);
    // The block would also accept the original deadline in this case. Check the stamp itself.
    expect(observedBlockSeconds[0]).toBeLessThan(deadlineAt(START));
    const [{ options: first }] = signedCalls;
    expect(first.functionName).toBe('swap-y-for-x-simple-range-multi');
    expect(first.functionArgs.slice(3, -1)).toEqual([v6.uintCV(23_500), v6.uintCV(8_250), v6.uintCV(7)]);
    expect(first.postConditions).toEqual(preparedPostConditions);
    expect(prepared.functionArgs).toEqual(preparedArgs);
    expectUnchangedIntent([50_000n, 75_000n, 112_500n, 150_000n]);
  });

  it('returns the original once when it confirms after the first replacement was accepted', async () => {
    CONFIG.TX_DEADLINE_SECONDS = 180;
    scenario = { confirmationAttempt: 1, confirmationDelayMs: 144_000 };
    const result = await submitWithConfirmation(add, BASE_FEE, 'original confirms after accepted replacement');

    expect([...mempool.keys()]).toEqual([txId(1), txId(2)]);
    expect(result).toMatchObject({ ok: true, txId: `0x${txId(1)}`, status: 'success', bumps: 1 });
    expect(observedTerminalIds).toEqual([txId(1)]);
    expect(observedBlockSeconds[0]).toBeGreaterThan(signedCalls[1].wallTimeMs / 1000);
    expectUnchangedIntent([50_000n, 75_000n]);
  });

  it('returns a single timeout when the status service is unavailable through the entire bump budget', async () => {
    CONFIG.MAX_TX_FEE_USTX = 200_000;
    scenario.statusUnavailable = true;
    const result = await submitWithConfirmation(withdraw(3), BASE_FEE, 'status unavailable through retry budget');

    const candidates = [txId(1), txId(2), txId(3), txId(4)];
    expect(result).toEqual({ ok: false, txId: `0x${txId(4)}`, status: 'timeout', fee: 168_750n, bumps: 3 });
    expect([...mempool.keys()]).toEqual(candidates);
    expect(new Set(failedLookupIds)).toEqual(new Set(candidates));
    expect(observedTerminalIds).toEqual([]);
    expectUnchangedIntent([50_000n, 75_000n, 112_500n, 168_750n]);
  });
});
