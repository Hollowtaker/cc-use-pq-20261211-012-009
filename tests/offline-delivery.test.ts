import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { encode, decode, type Check } from "../src/capsule/payload.js";
import { index } from "../src/capsule/layout.js";
import { compareReadings, formatReading, legacyReading, shortIntegerProjection } from "../src/capsule/measure.js";
import { review } from "../src/dispatch/witness.js";
import { buildOfflineDelivery, openOfflineDelivery } from "../src/delivery/offline.js";
import {
  BATCHES, NEAR_OVER, NEAR_UNDER, buildTenBatchScenario, tamperedSingleBatch,
} from "./offline-case.js";

const exec = promisify(execFile);

test("exact measures compare across scales and units without short-integer rounding", () => {
  const over = { digits: "90004", scale: 3, unit: "um" };
  const under = { digits: "89996", scale: 3, unit: "um" };
  const edge = { digits: "90000", scale: 3, unit: "um" };
  assert.equal(compareReadings(over, legacyReading(90)), 1);
  assert.equal(compareReadings(edge, legacyReading(90)), 0);
  assert.equal(compareReadings(under, legacyReading(90)), -1);
  // 0.35 mil == 8.89 µm via the exact rational unit table.
  assert.equal(compareReadings({ digits: "35", scale: 2, unit: "mil" }, { digits: "889", scale: 2, unit: "um" }), 0);
  assert.equal(formatReading(over), "90.004 µm");
  assert.equal(formatReading(under), "89.996 µm");
  assert.equal(formatReading(edge), "90.000 µm");
  assert.equal(shortIntegerProjection(over), 90); // the lossy short-integer view
  assert.equal(shortIntegerProjection(under), 89);

  const piece = encode(NEAR_OVER, 2, {
    slot: "check", first: 1, last: 2, measured: 90, result: "accept",
    reading: { digits: "90004", scale: 3, unit: "um" },
  });
  const decoded = decode(
    { slot: "check", edition: 2, batch: NEAR_OVER, offset: 0, size: piece.payload.length, fingerprint: "" },
    piece.payload,
  ) as Check;
  assert.equal(piece.payload.length, 20);
  assert.equal(decoded.measured, 90);
  assert.equal(decoded.reading?.digits, "90004");
  assert.equal(formatReading(decoded.reading!), "90.004 µm");

  // The legacy 9-byte wire still decodes to exactly the old shape.
  const legacy = encode(2401, 1, { slot: "check", first: 1, last: 2, measured: 81, result: "accept" });
  const legacyDecoded = decode(
    { slot: "check", edition: 1, batch: 2401, offset: 0, size: legacy.payload.length, fingerprint: "" },
    legacy.payload,
  );
  assert.deepEqual(legacyDecoded, { slot: "check", first: 1, last: 2, measured: 81, result: "accept" });
});

test("the two threshold-near batches get accurate conclusions in the mixed dataset", () => {
  const scenario = buildTenBatchScenario();
  const result = review(scenario.capsules);
  const byBatch = new Map(result.batches.map(row => [row.trace.number, row.decision]));
  const expected: Record<number, "accepted" | "held"> = {
    2401: "accepted", 2402: "accepted", 2403: "accepted",
    [NEAR_UNDER]: "accepted", [NEAR_OVER]: "held",
    2406: "accepted", 2407: "held", 2408: "held", 2409: "held", 2410: "held",
  };
  for (const batch of BATCHES) {
    assert.equal(byBatch.get(batch)?.state, expected[batch], `batch ${batch} should be ${expected[batch]}`);
  }
  assert.equal(byBatch.get(2403)?.maximumReading?.digits, "90"); // exact equality clears
  assert.equal(formatReading(byBatch.get(NEAR_UNDER)!.maximumReading!), "89.996 µm");
  assert.ok(byBatch.get(2408)!.reasons.includes("declared total differs from replay"));
  assert.ok(byBatch.get(2410)!.reasons.some(reason => reason.includes("conflicting closed recipe")));

  // Directly demonstrate why collapsing to the short integer is wrong.
  const newA = scenario.files.find(file => file.label === "NewLineA")!;
  const state = index(newA.bytes);
  const overEntry = state.entries.find(entry => entry.batch === NEAR_OVER && entry.slot === "check")!;
  const overCheck = decode(overEntry, newA.bytes.subarray(overEntry.offset, overEntry.offset + overEntry.size)) as Check;
  assert.equal(overCheck.measured > 90, false, "coarse u32 reading 90 would clear under the old rule");
  assert.equal(compareReadings(overCheck.reading!, legacyReading(90)), 1, "exact 90.004 must exceed 90");
});

test("ten mixed batches produce an offline package within 128 KiB that opens offline", () => {
  const scenario = buildTenBatchScenario();
  const pkg = buildOfflineDelivery(scenario.capsules, {
    capBytes: 128 * 1024, site: "ReceivingDesk", issuedAt: 1_797_000_000_000, summary: scenario.summary,
  });
  assert.ok(pkg.report.fileBytes <= 128 * 1024, `package is ${pkg.report.fileBytes} bytes, over 128 KiB`);
  assert.equal(pkg.batches.length, 10);
  assert.deepEqual(pkg.report.includedBatches, [...BATCHES]);
  assert.equal(pkg.report.complete, true);
  assert.equal(pkg.report.excluded.length, 0);

  const receipt = openOfflineDelivery(structuredClone(pkg), "ReceivingDesk");
  assert.equal(receipt.ok, true, receipt.reason);
  assert.equal(receipt.complete, true);
  const states = new Map(receipt.verified.map(row => [row.batch, row.state]));
  assert.equal(states.get(NEAR_UNDER), "accepted");
  assert.equal(states.get(NEAR_OVER), "held");
  const overSection = pkg.batches.find(row => row.batch === NEAR_OVER)!;
  assert.equal(overSection.readings[0]!.text, "90.004 µm");
  assert.equal(overSection.readings[0]!.mark, "accept"); // device's coarse mark is not trusted
  const underSection = pkg.batches.find(row => row.batch === NEAR_UNDER)!;
  assert.equal(underSection.readings[0]!.text, "89.996 µm");
  // Every proof fingerprint ties the compact entry back to the original extent digest.
  for (const section of pkg.batches) {
    assert.ok(section.proofs.length >= 4);
    assert.ok(section.capsule.length > 0);
  }
  // Planted summary inconsistencies are reconciled, not silently trusted.
  const reconciliation = new Map(pkg.report.reconciliation.map(row => [row.label, row.status]));
  assert.equal(reconciliation.get("NewLineA"), "digest");
  assert.equal(reconciliation.get("OldLineB"), "size");
  assert.equal(reconciliation.get("OldLineA"), "match");

  assert.equal(openOfflineDelivery(structuredClone(pkg), "WrongSite").ok, false);
  const tampered = structuredClone(pkg);
  tampered.batches[0]!.reasons.push("forged");
  assert.match(openOfflineDelivery(tampered).reason ?? "", /digest/);
  const damaged = structuredClone(pkg);
  damaged.batches[0]!.capsule = "A".repeat(damaged.batches[0]!.capsule.length);
  assert.equal(openOfflineDelivery(damaged).ok, false);
});

test("a tight cap yields a valid partial package with explicit undeliverable scope", () => {
  const scenario = buildTenBatchScenario();
  const cap = 8192;
  const partial = buildOfflineDelivery(scenario.capsules, { capBytes: cap, issuedAt: 1 });
  assert.ok(partial.report.fileBytes <= cap, `partial package ${partial.report.fileBytes} > ${cap}`);
  assert.ok(partial.batches.length > 0, "at least the highest-priority batch should fit");
  assert.ok(partial.batches.length < 10, "the tight cap must exclude some batches");
  assert.equal(partial.report.complete, false);
  const budget = partial.report.excluded.filter(row => row.stage === "budget");
  assert.ok(budget.length >= 1);
  for (const row of budget) {
    assert.ok((row.neededBytes ?? 0) > 0);
    assert.match(row.reason, /cap/);
  }
  const included = new Set(partial.report.includedBatches);
  assert.ok(budget.every(row => !included.has(row.batch)));
  const receipt = openOfflineDelivery(structuredClone(partial));
  assert.equal(receipt.ok, true, receipt.reason);
  assert.equal(receipt.complete, false);
  assert.deepEqual(receipt.excluded.map(row => row.batch).sort((a, b) => a - b),
    partial.report.excluded.map(row => row.batch).sort((a, b) => a - b));
});

test("tampered and unsealed evidence is reported as integrity scope, never compacted as trusted", () => {
  const bad = tamperedSingleBatch(2499);
  const pkg = buildOfflineDelivery([bad], { capBytes: 128 * 1024, issuedAt: 1 });
  assert.equal(pkg.batches.length, 0);
  const scope = pkg.report.excluded.find(row => row.batch === 2499)!;
  assert.equal(scope.stage, "integrity");
  const codes = pkg.report.findings.map(row => row.code);
  assert.ok(codes.includes("entry-content"));
  assert.ok(codes.includes("footer"));
  const receipt = openOfflineDelivery(pkg);
  assert.equal(receipt.ok, true); // the package itself is authentic and honestly empty
  assert.equal(receipt.complete, false);
});

test("CLI deliver and open-delivery round-trip the ten-batch scenario", async t => {
  const root = resolve(import.meta.dirname, "../..");
  const folder = await mkdtemp(join(tmpdir(), "pq-offline-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const scenario = buildTenBatchScenario();
  const capsuleDir = join(folder, "capsules");
  await mkdir(capsuleDir, { recursive: true });
  for (const file of scenario.files) await writeFile(join(capsuleDir, file.label + ".bin"), file.bytes);
  const manifestPath = join(folder, "manifest.json");
  await writeFile(manifestPath, JSON.stringify(scenario.manifest));
  const configPath = join(folder, "config.json");
  await writeFile(configPath, JSON.stringify({
    capBytes: 128 * 1024, site: "CliDesk", issuedAt: 1_797_000_000_000, summary: scenario.summary,
  }));
  const packagePath = join(folder, "offline.json");
  const run = (...args: string[]) => exec(process.execPath, [join(root, "dist", "src", "cli.js"), ...args], { cwd: root });

  const delivered = JSON.parse((await run("deliver", manifestPath, configPath, packagePath)).stdout) as {
    bytes: number; included: number[]; complete: boolean; digest: string;
  };
  assert.ok(delivered.bytes <= 128 * 1024);
  assert.equal(delivered.included.length, 10);
  assert.equal(delivered.complete, true);
  const onDisk = await readFile(packagePath, "utf8");
  assert.equal(Buffer.byteLength(onDisk), delivered.bytes);

  const opened = JSON.parse((await run("open-delivery", packagePath, "CliDesk")).stdout) as { ok: boolean; complete: boolean };
  assert.equal(opened.ok, true);
  assert.equal(opened.complete, true);

  try {
    await run("open-delivery", packagePath, "WrongSite");
    assert.fail("wrong site must fail");
  } catch (error) {
    const stdout = (error as { stdout?: string }).stdout ?? "";
    assert.match(stdout, /destination site differs/);
  }
});
