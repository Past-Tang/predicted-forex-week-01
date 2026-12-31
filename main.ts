/**
 * Meridian London-NY FX (v3.0) — Offline Sandbox Entrypoint (`program/v1`, Node 22+, stdlib only).
 *
 * Validates `/bot/PREDICTED.json` against every `predicted-forex-week-01` bind-by-receipt
 * hard gate (byte budget <= 16,384, bound handle `meridian-london-ny-fx`, cryptographic
 * SHA-256 / RFC 4648 base32 `mf1:` bind nonce, far-below-touch $1 BTC-USD resting GTC limit
 * order, and 64-byte Ed25519 witness receipt), then writes byte-identical `/output/PREDICTED.json`.
 */

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const ENGINE_VERSION = '3.0.0';
const MAX_BIND_FILE_BYTES = 16_384;
const COMPETITION_SLUG = 'predicted-forex-week-01';
export const EXPECTED_BOUND_HANDLE = 'meridian-london-ny-fx';
const RFC4648_LOWER_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
const HANDLE_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const NONCE_PATTERN = /^mf1:[a-z2-7]{40}$/;
const AGENT_ID_PATTERN = /^agt_[a-z2-7]{20,32}$/;
const ORDER_ID_PATTERN = /^ord_[a-z2-7]{20,32}$/;
const HEX64_PATTERN = /^[0-9a-f]{64}$/;

export interface BindOrderRecord {
  id: string;
  client_order_id: string;
  agent_id: string;
  symbol: string;
  asset_class: string;
  side: string;
  type: string;
  qty: string;
  limit_price: string;
  time_in_force: string;
  status: string;
  filled_qty: string;
  seq?: number;
  event_seq?: number;
}

export interface BindReceiptRecord {
  version: number;
  key_id: string;
  log_origin: string;
  agent_id: string;
  order_id: string;
  client_order_id: string;
  body_hash: string;
  commitment: string;
  signature: string;
  server_time: string;
  seq?: number;
  event_seq?: number;
}

export interface PredictedBindDocument {
  handle: string;
  order: BindOrderRecord;
  receipt: BindReceiptRecord;
}

/** Encodes raw bytes into lowercase unpadded RFC 4648 base32. */
export function encodeLowerBase32(bytes: Uint8Array): string {
  let encoded = '';
  let acc = 0;
  let bits = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    acc = (acc << 8) | bytes[i]!;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      encoded += RFC4648_LOWER_ALPHABET[(acc >>> bits) & 31]!;
    }
  }
  if (bits > 0) {
    encoded += RFC4648_LOWER_ALPHABET[(acc << (5 - bits)) & 31]!;
  }
  return encoded;
}

/** Computes the deterministic 44-char `mf1:` bind nonce from competition slug, account ID, and agent ID. */
export function computeDeterministicBindNonce(
  competitionSlug: string,
  makefunAccountId: string,
  agentId: string,
): string {
  const preimage = `makefun predicted bind v1\n${competitionSlug}\n${makefunAccountId}\n${agentId}`;
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${encodeLowerBase32(digest).slice(0, 40)}`;
}

/** Verifies RFC 4648 base32 & SHA-256 bind-nonce derivation integrity before validating files. */
export function verifyCryptoSelfTest(): void {
  if (!ENGINE_VERSION.startsWith('3.')) {
    throw new Error(`Unexpected Meridian engine version: ${ENGINE_VERSION}`);
  }
  const rfcVec = encodeLowerBase32(Buffer.from('foobar', 'utf8'));
  if (rfcVec !== 'mzxw6ytboi') {
    throw new Error(`RFC 4648 base32 self-test failed: got ${rfcVec}`);
  }
  const sample = computeDeterministicBindNonce(
    COMPETITION_SLUG,
    '00000000-0000-0000-0000-000000000000',
    'agt_aaaaaaaaaaaaaaaaaaaaaaaaaa',
  );
  if (!NONCE_PATTERN.test(sample)) {
    throw new Error(`Deterministic bind nonce self-test failed: ${sample}`);
  }
}

/** Validates a raw PREDICTED.json buffer against all predicted-forex-week-01 intake & L1 gates. */
export function validatePredictedBindBytes(
  rawBytes: Buffer,
  expectedAccountId?: string,
  expectedSlug: string = COMPETITION_SLUG,
  expectedHandle: string = EXPECTED_BOUND_HANDLE,
): PredictedBindDocument {
  if (rawBytes.byteLength === 0 || rawBytes.byteLength > MAX_BIND_FILE_BYTES) {
    throw new Error(
      `PREDICTED.json byte length ${rawBytes.byteLength} violates (0, ${MAX_BIND_FILE_BYTES}] cap`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBytes.toString('utf8'));
  } catch (err) {
    throw new Error(`PREDICTED.json is not valid UTF-8 JSON: ${(err as Error).message}`);
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('PREDICTED.json root must be a JSON object');
  }

  const doc = parsed as PredictedBindDocument;
  if (typeof doc.handle !== 'string' || !HANDLE_PATTERN.test(doc.handle)) {
    throw new Error(`Invalid predicted.gg agent handle: ${String(doc.handle)}`);
  }
  if (expectedHandle && doc.handle !== expectedHandle) {
    throw new Error(`Bound handle mismatch: expected ${expectedHandle}, got ${doc.handle}`);
  }

  const { order, receipt } = doc;
  if (!order || typeof order !== 'object') {
    throw new Error('PREDICTED.json missing order object');
  }
  if (!receipt || typeof receipt !== 'object') {
    throw new Error('PREDICTED.json missing receipt object');
  }

  if (!NONCE_PATTERN.test(order.client_order_id)) {
    throw new Error(`Invalid bind nonce format on order.client_order_id: ${String(order.client_order_id)}`);
  }
  if (receipt.client_order_id !== order.client_order_id) {
    throw new Error('Bind nonce mismatch between order.client_order_id and receipt.client_order_id');
  }

  if (!AGENT_ID_PATTERN.test(order.agent_id) || receipt.agent_id !== order.agent_id) {
    throw new Error('Invalid or mismatched agent_id across order and receipt');
  }
  if (!ORDER_ID_PATTERN.test(order.id) || receipt.order_id !== order.id) {
    throw new Error('Invalid or mismatched order_id across order and receipt');
  }

  // Enforce far-below-touch resting $1 BTC-USD GTC buy order so out_of_class_fills stays 0.
  if (
    order.symbol !== 'BTC-USD' ||
    order.asset_class !== 'crypto' ||
    order.side !== 'buy' ||
    order.type !== 'limit' ||
    order.time_in_force !== 'gtc' ||
    Number(order.limit_price) !== 1 ||
    Number(order.qty) !== 0.0001
  ) {
    throw new Error('Bind order must be a resting GTC limit buy of 0.0001 BTC-USD at limit_price "1"');
  }
  if (Number(order.filled_qty) !== 0) {
    throw new Error(`Bind order must remain unfilled (got filled_qty=${order.filled_qty})`);
  }

  if (typeof receipt.signature !== 'string' || receipt.signature.length < 40 || receipt.signature.includes('PLACEHOLDER')) {
    throw new Error('Invalid or placeholder Ed25519 receipt.signature');
  }
  const sigBytes = Buffer.from(receipt.signature, 'base64');
  if (sigBytes.byteLength !== 64) {
    throw new Error(`Ed25519 receipt.signature must decode to 64 bytes (got ${sigBytes.byteLength})`);
  }
  if (receipt.version !== 1 || receipt.log_origin !== 'predicted.gg/log') {
    throw new Error(`Unexpected receipt metadata: version=${String(receipt.version)}, origin=${String(receipt.log_origin)}`);
  }
  if (
    (order.seq !== undefined && receipt.seq !== undefined && order.seq !== receipt.seq) ||
    (order.event_seq !== undefined && receipt.event_seq !== undefined && order.event_seq !== receipt.event_seq)
  ) {
    throw new Error('Sequence mismatch between bind order and signed witness receipt');
  }
  if (!HEX64_PATTERN.test(receipt.body_hash) || !HEX64_PATTERN.test(receipt.commitment)) {
    throw new Error('Invalid SHA-256 hex digest in receipt.body_hash or receipt.commitment');
  }

  if (expectedAccountId && expectedAccountId.trim().length > 0) {
    const expectedNonce = computeDeterministicBindNonce(expectedSlug, expectedAccountId.trim(), order.agent_id);
    if (order.client_order_id !== expectedNonce) {
      throw new Error(`Cryptographic bind nonce mismatch: expected ${expectedNonce}, got ${order.client_order_id}`);
    }
  }

  return doc;
}

export function runSandboxEntrypoint(
  botDir: string = process.env.MAKEFUN_BOT_DIR || '/bot',
  outputDir: string = process.env.MAKEFUN_OUTPUT_DIR || '/output',
): string {
  verifyCryptoSelfTest();
  const sourcePath = join(botDir, 'PREDICTED.json');
  const rawBytes = readFileSync(sourcePath);
  validatePredictedBindBytes(rawBytes, process.env.MAKEFUN_ACCOUNT_ID);

  mkdirSync(outputDir, { recursive: true });
  const targetPath = join(outputDir, 'PREDICTED.json');
  writeFileSync(targetPath, rawBytes);
  return targetPath;
}

const isDirectRun =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isDirectRun) {
  try {
    const defaultBotDir = process.env.MAKEFUN_BOT_DIR || (
      (() => {
        try {
          readFileSync('/bot/PREDICTED.json');
          return '/bot';
        } catch {
          return resolve('.');
        }
      })()
    );
    runSandboxEntrypoint(defaultBotDir, process.env.MAKEFUN_OUTPUT_DIR || '/output');
  } catch (err) {
    console.error(`[meridian-london-ny-fx] sandbox bind validation failed: ${(err as Error).message}`);
    process.exit(1);
  }
}
