import { createHash } from "node:crypto";
import { encode, type Payload } from "../src/capsule/payload.js";
import { index, wrap, type Piece } from "../src/capsule/layout.js";
import type { Capsule } from "../src/capsule/intake.js";
import { depot, type Depot } from "../src/capsule/depot.js";

/** Release threshold shared by every scenario recipe (90 µm nominal). */
export const LIMIT = 90;
/** The two batches designed to sit closest to the threshold. */
export const NEAR_UNDER = 2404; // 89.996 µm -> exact pass
export const NEAR_OVER = 2405; // 90.004 µm -> exact hold (short-integer view: 90 -> false clear)
export const BATCHES = [2401, 2402, 2403, NEAR_UNDER, NEAR_OVER, 2406, 2407, 2408, 2409, 2410] as const;

export interface ScenarioCapsuleFile {
  label: string;
  serial: bigint;
  bytes: Buffer;
  /** Batch numbers whose entries live in this capsule. */
  batches: number[];
}

export interface OfflineScenario {
  capsules: Capsule[];
  files: ScenarioCapsuleFile[];
  manifest: { capsules: { label: string; file: string }[] };
  summary: Depot;
  plantedSummary: { label: string; kind: "digest" | "size" }[];
}

function recipePiece(batch: number, edition: 1 | 2, overrides: Partial<Extract<Payload, { slot: "recipe" }>> = {}): Piece {
  return encode(batch, edition, {
    slot: "recipe", revision: 10 + (batch % 7), family: 2 + (batch % 5),
    phases: [4, 6], limit: LIMIT, ...overrides,
  });
}

function stepPiece(batch: number, edition: 1 | 2, sequence: 1 | 2, amount: number): Piece {
  if (sequence === 1) {
    return encode(batch, edition, { slot: "step", phase: 4, sequence: 1, start: 10, finish: 12, area: 600, amount });
  }
  return encode(batch, edition, { slot: "step", phase: 6, sequence: 2, start: 12, finish: 19, area: 800, amount });
}

function checkPiece(
  batch: number,
  edition: 1 | 2,
  measured: number,
  reading?: { digits: string; scale: number; unit: string },
  mark: "accept" | "hold" = "accept",
): Piece {
  return encode(batch, edition, reading
    ? { slot: "check", first: 1, last: 2, measured, result: mark, reading }
    : { slot: "check", first: 1, last: 2, measured, result: mark });
}

function closePiece(batch: number, edition: 1 | 2, amount = 60): Piece {
  return encode(batch, edition, { slot: "close", last: 2, count: 2, amount });
}

function makeFile(label: string, serial: bigint, batches: number[], pieces: Piece[]): ScenarioCapsuleFile {
  return { label, serial, bytes: wrap(serial, pieces), batches: [...batches] };
}

/**
 * Build the mixed old/new ten-batch dataset:
 *  - OldLineA/OldLineB: edition-1 narrow records, integer µm readings.
 *  - NewLineA/NewLineB: edition-2 wide records plus 20-byte precision checks
 *    carrying exact digits/scale/unit.
 *  - 2408 carries a closing-summary total that disagrees with replay.
 *  - 2410 carries two conflicting closed recipe summaries.
 *  - A stock summary with two planted digest/size inconsistencies is returned
 *    for reconciliation checks.
 */
export function buildTenBatchScenario(): OfflineScenario {
  const oldA: Piece[] = [];
  // 2401: ordinary old-device pass at 81.
  oldA.push(recipePiece(2401, 1), stepPiece(2401, 1, 1, 25), stepPiece(2401, 1, 2, 35), checkPiece(2401, 1, 81), closePiece(2401, 1));
  // 2402: old-device pass at 88.
  oldA.push(recipePiece(2402, 1, { revision: 12 }), stepPiece(2402, 1, 1, 25), stepPiece(2402, 1, 2, 35), checkPiece(2402, 1, 88), closePiece(2402, 1));
  // 2403: old integer reading exactly on the 90 threshold -> equality clears.
  oldA.push(recipePiece(2403, 1, { revision: 13 }), stepPiece(2403, 1, 1, 25), stepPiece(2403, 1, 2, 35), checkPiece(2403, 1, 90), closePiece(2403, 1));
  // 2407: old integer reading over the threshold -> held.
  oldA.push(recipePiece(2407, 1, { revision: 17 }), stepPiece(2407, 1, 1, 25), stepPiece(2407, 1, 2, 35), checkPiece(2407, 1, 92), closePiece(2407, 1));

  const oldB: Piece[] = [];
  // 2408: sealed records but closing summary claims 63 while stages sum to 60.
  oldB.push(recipePiece(2408, 1, { revision: 18 }), stepPiece(2408, 1, 1, 25), stepPiece(2408, 1, 2, 35), checkPiece(2408, 1, 80), closePiece(2408, 1, 63));
  // 2410: two conflicting closed recipe summaries for the same batch.
  oldB.push(
    recipePiece(2410, 1, { revision: 21, family: 5, limit: 90 }),
    recipePiece(2410, 1, { revision: 22, family: 5, limit: 95 }),
    stepPiece(2410, 1, 1, 25), stepPiece(2410, 1, 2, 35),
    checkPiece(2410, 1, 86), closePiece(2410, 1),
  );

  const newA: Piece[] = [];
  // 2404: mixed editions inside one batch (narrow edition-1 steps, precision check).
  newA.push(
    recipePiece(NEAR_UNDER, 2, { revision: 31, family: 3 }),
    stepPiece(NEAR_UNDER, 1, 1, 25), stepPiece(NEAR_UNDER, 1, 2, 35),
    checkPiece(NEAR_UNDER, 2, 89, { digits: "89996", scale: 3, unit: "um" }),
    closePiece(NEAR_UNDER, 2),
  );
  // 2405: exact 90.004 > 90 -> must hold; the coarse u32 projection is 90,
  // which a short-integer pipeline would compare as 90 > 90 = false.
  newA.push(
    recipePiece(NEAR_OVER, 2, { revision: 32, family: 3 }),
    stepPiece(NEAR_OVER, 1, 1, 25), stepPiece(NEAR_OVER, 1, 2, 35),
    checkPiece(NEAR_OVER, 2, 90, { digits: "90004", scale: 3, unit: "um" }, "accept"),
    closePiece(NEAR_OVER, 2),
  );

  const newB: Piece[] = [];
  // 2406: new record with three digits, 88.500 -> pass.
  newB.push(
    recipePiece(2406, 2, { revision: 41, family: 4 }),
    stepPiece(2406, 2, 1, 25), stepPiece(2406, 2, 2, 35),
    checkPiece(2406, 2, 88, { digits: "88500", scale: 3, unit: "um" }),
    closePiece(2406, 2),
  );
  // 2409: new precision reading 91.250 -> over -> held.
  newB.push(
    recipePiece(2409, 2, { revision: 42, family: 4 }),
    stepPiece(2409, 2, 1, 25), stepPiece(2409, 2, 2, 35),
    checkPiece(2409, 2, 91, { digits: "91250", scale: 3, unit: "um" }),
    closePiece(2409, 2),
  );

  const files: ScenarioCapsuleFile[] = [
    makeFile("OldLineA", 71_001n, [2401, 2402, 2403, 2407], oldA),
    makeFile("OldLineB", 71_002n, [2408, 2410], oldB),
    makeFile("NewLineA", 71_003n, [NEAR_UNDER, NEAR_OVER], newA),
    makeFile("NewLineB", 71_004n, [2406, 2409], newB),
  ];
  const capsules: Capsule[] = files.map(file => ({ label: file.label, bytes: file.bytes }));
  const manifest = { capsules: files.map(file => ({ label: file.label, file: `capsules/${file.label}.bin` })) };

  const summary = depot("StockDesk", 2000, 0, files.map((file, index) => ({
    capsule: { label: file.label, bytes: file.bytes }, arrived: 100 + index * 50,
  })));
  const plantedSummary: OfflineScenario["plantedSummary"] = [];
  const digestTarget = summary.receipts.find(row => row.label === "NewLineA")!;
  digestTarget.digest = createHash("sha256").update("planted-summary-digest-mismatch").digest("hex");
  plantedSummary.push({ label: "NewLineA", kind: "digest" });
  const sizeTarget = summary.receipts.find(row => row.label === "OldLineB")!;
  sizeTarget.bytes += 13;
  plantedSummary.push({ label: "OldLineB", kind: "size" });

  return { capsules, files, manifest, summary, plantedSummary };
}

/** A single sealed capsule whose first step entry is tampered after wrapping. */
export function tamperedSingleBatch(batch = 2499): Capsule {
  const pieces: Piece[] = [
    recipePiece(batch, 1, { revision: 99, family: 9 }),
    stepPiece(batch, 1, 1, 25), stepPiece(batch, 1, 2, 35),
    checkPiece(batch, 1, 84), closePiece(batch, 1),
  ];
  const file = makeFile("TamperedLine", 72_001n, [batch], pieces);
  const state = index(file.bytes);
  const target = state.entries.find(entry => entry.slot === "step")!;
  const damaged = Buffer.from(file.bytes);
  damaged[target.offset + 4] ^= 0x80; // corrupt the start-time field of step 1
  return { label: "TamperedLine", bytes: damaged };
}
