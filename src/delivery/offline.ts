import { createHash } from "node:crypto";
import { hash, index, wrap, type Slot } from "../capsule/layout.js";
import { decode, type Check } from "../capsule/payload.js";
import { receive, type Capsule, type Item } from "../capsule/intake.js";
import { readDepot, type Depot } from "../capsule/depot.js";
import { review } from "../dispatch/witness.js";
import { formatReading, type Reading } from "../capsule/measure.js";

export const OFFLINE_FORMAT = "coating-offline/1";
export const DEFAULT_DELIVERY_CAP = 128 * 1024; // 128 KiB
export const MIN_DELIVERY_CAP = 512;
export const MAX_DELIVERY_CAP = 16 * 1024 * 1024;
export const MAX_DELIVERY_BATCHES = 128;
const COMPACT_SERIAL_BASE = 9_200_000_000_000_000_000n;
const LABEL_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,47}$/;
const SITE_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;

export interface DeliveryConfig {
  /** Exact package file budget in bytes (default 128 KiB). */
  capBytes?: number;
  /** Receiving station identity carried by the package. */
  site?: string;
  /** Fixed issuance timestamp (ms); defaults to the current clock. */
  issuedAt?: number;
  /** Explicit ordered batch set; defaults to every batch found. */
  batches?: number[];
  /** Lower priority number is packed first; missing priority sorts after. */
  priority?: Record<string, number>;
  /** Prefix for per-batch compact capsule labels (default "CB-"). */
  compactPrefix?: string;
  /** Optional stock summary (coating-depot/1) reconciled against the bytes. */
  summary?: unknown;
}

export interface EntryProof {
  slot: Slot;
  edition: number;
  batch: number;
  /** Original source capsule label. */
  label: string;
  /** Original source capsule serial as decimal string. */
  serial: string;
  /** Entry extent inside the original capsule. */
  offset: number;
  size: number;
  /** Payload fingerprint (first 16 sha256 bytes, hex); unchanged by compaction. */
  digest: string;
}

export interface ReadingView {
  first: number;
  last: number;
  mark: "accept" | "hold";
  /** Coarse short-integer value decoded from the legacy u32 field. */
  measured: number;
  /** Exact original-unit reading. */
  reading: Reading;
  /** Exact rendering with the original unit, e.g. "90.004 µm". */
  text: string;
  /** Raw check payload as base64 (the original bytes, verbatim). */
  raw: string;
  proof: EntryProof;
}

export interface BatchDelivery {
  batch: number;
  state: "accepted" | "held";
  reasons: string[];
  covered: number[];
  threshold: Reading | null;
  maximum: Reading | null;
  readings: ReadingView[];
  compactLabel: string;
  compactSerial: string;
  compactDigest: string;
  compactSize: number;
  /** Base64 compact CCT1 capsule containing the batch's sealed evidence verbatim. */
  capsule: string;
  proofs: EntryProof[];
  sealedEntries: number;
  unsealedEntries: number;
}

export type ExcludedStage = "budget" | "integrity" | "unresolved";

export interface ExcludedScope {
  batch: number;
  stage: ExcludedStage;
  reason: string;
  /** Standalone JSON section cost for a budget omission. */
  neededBytes?: number;
  compactSize?: number;
  labels?: string[];
  codes?: string[];
}

export interface ReconcileRow {
  label: string;
  status: "match" | "missing" | "size" | "serial" | "digest" | "invalid" | "unlisted";
  detail?: string;
  summaryBytes?: number;
  actualBytes?: number;
}

export interface CapsuleFinding {
  label: string;
  kind: "directory" | "decode" | "intake";
  code?: string;
  location: number;
  slot?: Slot;
  batch?: number;
  message?: string;
}

export interface DeliveryReport {
  capBytes: number;
  /** Exact bytes of the written package (compact JSON plus one newline). */
  fileBytes: number;
  compactBytes: number;
  includedBatches: number[];
  /** Every requested batch was packaged with its sealed evidence. */
  complete: boolean;
  excluded: ExcludedScope[];
  reconciliation: ReconcileRow[];
  findings: CapsuleFinding[];
  findingsTruncated: boolean;
}

export interface OfflinePackage {
  format: "coating-offline/1";
  site?: string;
  issuedAt: number;
  capBytes: number;
  batches: BatchDelivery[];
  report: DeliveryReport;
  digest: string;
}

export interface DeliveryReceipt {
  ok: boolean;
  complete: boolean;
  site?: string;
  capBytes: number;
  digest: string;
  verified: { batch: number; state: "accepted" | "held"; readings: { interval: string; text: string; unit: string }[] }[];
  included: number[];
  excluded: ExcludedScope[];
  reconciliation: ReconcileRow[];
  findings: CapsuleFinding[];
  reason?: string;
}

/* ------------------------------------------------------------------ */
/* canonical JSON + digest                                             */
/* ------------------------------------------------------------------ */

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, item]) => item !== undefined)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => [key, stable(item)]),
    );
  }
  return value;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(stable(value));
}

export function packageDigest(pkg: Omit<OfflinePackage, "digest"> | OfflinePackage): string {
  const { digest: _digest, ...body } = pkg as OfflinePackage;
  return createHash("sha256").update(canonicalJson(body)).digest("hex");
}

export function packageFileBytes(pkg: OfflinePackage): number {
  return Buffer.byteLength(JSON.stringify(pkg) + "\n", "utf8");
}

/**
 * Seal a package: the digest covers `report.fileBytes`, while that field is the
 * exact byte length of the serialized file (JSON + newline) including the
 * digest. Iterate to the fixed point so the signed value and the file size
 * agree exactly.
 */
function sealPackage(pkg: OfflinePackage): OfflinePackage {
  for (let attempt = 0; attempt < 12; attempt++) {
    pkg.digest = packageDigest(pkg);
    const measured = packageFileBytes(pkg);
    if (pkg.report.fileBytes === measured) return pkg;
    pkg.report.fileBytes = measured;
  }
  pkg.digest = packageDigest(pkg);
  pkg.report.fileBytes = packageFileBytes(pkg);
  pkg.digest = packageDigest(pkg);
  return pkg;
}

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

function validateConfig(config: DeliveryConfig): { capBytes: number; issuedAt: number; compactPrefix: string } {
  const capBytes = config.capBytes ?? DEFAULT_DELIVERY_CAP;
  if (!Number.isSafeInteger(capBytes) || capBytes < MIN_DELIVERY_CAP || capBytes > MAX_DELIVERY_CAP) {
    throw new Error("invalid delivery byte cap");
  }
  const issuedAt = config.issuedAt ?? Date.now();
  if (!Number.isSafeInteger(issuedAt) || issuedAt < 0) throw new Error("invalid delivery timestamp");
  if (config.site !== undefined && !SITE_PATTERN.test(config.site)) throw new Error("invalid receiving site");
  const compactPrefix = config.compactPrefix ?? "CB-";
  if (!/^[A-Za-z][A-Za-z0-9_.-]{0,31}$/.test(compactPrefix)) throw new Error("invalid compact label prefix");
  if (config.batches !== undefined) {
    if (!Array.isArray(config.batches) || config.batches.length === 0 || config.batches.length > MAX_DELIVERY_BATCHES) {
      throw new Error("invalid delivery batch list");
    }
    const seen = new Set<number>();
    for (const batch of config.batches) {
      if (!Number.isInteger(batch) || batch < 1 || batch > 0xffffffff || seen.has(batch)) {
        throw new Error("invalid or repeated delivery batch");
      }
      seen.add(batch);
    }
  }
  if (config.priority !== undefined) {
    if (!config.priority || typeof config.priority !== "object" || Array.isArray(config.priority)) {
      throw new Error("invalid delivery priority map");
    }
    for (const [key, value] of Object.entries(config.priority)) {
      if (!/^\d+$/.test(key) || !Number.isSafeInteger(value) || value < 0) throw new Error("invalid delivery priority");
    }
  }
  return { capBytes, issuedAt, compactPrefix };
}

function strictBase64(content: string, size: number, digest: string): Buffer | undefined {
  if (!Number.isSafeInteger(size) || size < 1 || size > 4 * 1024 * 1024 ||
    typeof content !== "string" || content.length !== 4 * Math.ceil(size / 3) ||
    /[^A-Za-z0-9+/=]/.test(content)) {
    return undefined;
  }
  const raw = Buffer.from(content, "base64");
  if (raw.length !== size || raw.toString("base64") !== content || hash(raw).toString("hex") !== digest) return undefined;
  return raw;
}

function reconcile(summary: Depot | undefined, input: readonly Capsule[]): ReconcileRow[] {
  if (!summary) return [];
  const available = new Map(input.map(row => [row.label, row]));
  const rows: ReconcileRow[] = [];
  const listed = new Set<string>();
  for (const receipt of summary.receipts) {
    listed.add(receipt.label);
    const file = available.get(receipt.label);
    if (!file) {
      rows.push({ label: receipt.label, status: "missing", summaryBytes: receipt.bytes });
      continue;
    }
    if (receipt.bytes !== file.bytes.length) {
      rows.push({ label: receipt.label, status: "size", detail: `summary ${receipt.bytes} != actual ${file.bytes.length}`, summaryBytes: receipt.bytes, actualBytes: file.bytes.length });
      continue;
    }
    try {
      const indexed = index(file.bytes);
      if (indexed.serial.toString() !== receipt.serial) {
        rows.push({ label: receipt.label, status: "serial", detail: `summary serial ${receipt.serial} != actual ${indexed.serial.toString()}`, actualBytes: file.bytes.length });
      } else if (indexed.material !== receipt.digest) {
        rows.push({ label: receipt.label, status: "digest", detail: "summary digest differs from capsule material hash", actualBytes: file.bytes.length });
      } else {
        rows.push({ label: receipt.label, status: "match", actualBytes: file.bytes.length });
      }
    } catch {
      rows.push({ label: receipt.label, status: "invalid", detail: "capsule cannot be indexed", actualBytes: file.bytes.length });
    }
  }
  for (const capsule of input) {
    if (!listed.has(capsule.label)) rows.push({ label: capsule.label, status: "unlisted", actualBytes: capsule.bytes.length });
  }
  return rows.sort((a, b) => a.label.localeCompare(b.label));
}

function collectFindings(reports: ReturnType<typeof review>["capsules"]): CapsuleFinding[] {
  const findings: CapsuleFinding[] = [];
  for (const report of reports) {
    for (const issue of report.issues) {
      findings.push({
        label: report.label, kind: "directory", code: issue.code, location: issue.location,
        ...(issue.slot !== undefined ? { slot: issue.slot } : {}),
        ...(issue.batch !== undefined ? { batch: issue.batch } : {}),
      });
    }
    for (const rejected of report.rejected) {
      findings.push({ label: report.label, kind: "decode", location: rejected.location, batch: rejected.batch, message: rejected.message });
    }
    if (report.problem) {
      findings.push({ label: report.label, kind: "intake", location: 0, message: report.problem });
    }
  }
  return findings.sort((a, b) => a.label.localeCompare(b.label) || a.location - b.location);
}

interface Candidate {
  section: BatchDelivery;
  cost: number;
}

/* ------------------------------------------------------------------ */
/* builder                                                             */
/* ------------------------------------------------------------------ */

export function buildOfflineDelivery(input: readonly Capsule[], config: DeliveryConfig = {}): OfflinePackage {
  const cfg = validateConfig(config);
  if (input.length > 32) throw new Error("too many capsules");
  const intake = receive(input);
  const result = review(input);
  const decisions = new Map(result.batches.map(row => [row.trace.number, row.decision]));
  const sourceBytes = new Map(input.map(capsule => [capsule.label, capsule.bytes]));
  if (sourceBytes.size !== input.length) throw new Error("duplicate capsule label");

  let summary: Depot | undefined;
  if (config.summary !== undefined) summary = readDepot(config.summary);
  const reconciliation = reconcile(summary, input);
  const allFindings = collectFindings(result.capsules);
  const FINDING_LIMIT = 256;
  const findings = allFindings.slice(0, FINDING_LIMIT);
  const findingsTruncated = allFindings.length > FINDING_LIMIT;

  const known = new Set(result.batches.map(row => row.trace.number));
  let targets: number[];
  if (config.batches) {
    targets = [...config.batches];
  } else {
    targets = [...known].sort((a, b) => a - b);
  }
  const priorityOf = (batch: number): number => {
    const raw = config.priority?.[String(batch)];
    return typeof raw === "number" ? raw : Number.MAX_SAFE_INTEGER;
  };
  targets = [...targets].sort((a, b) => priorityOf(a) - priorityOf(b) || a - b);
  if (targets.length > MAX_DELIVERY_BATCHES) throw new Error("delivery supports at most 128 batches");

  const excluded: ExcludedScope[] = [];
  const candidates: Candidate[] = [];

  for (const batch of targets) {
    const decision = decisions.get(batch);
    const items = intake.batches.get(batch) ?? [];
    if (!decision || !known.has(batch)) {
      excluded.push({
        batch, stage: "unresolved",
        reason: "no batch entry in the received capsule set",
        labels: [], codes: [],
      });
      continue;
    }
    const sealed = items.filter(item => item.closedCapsule);
    if (!sealed.length) {
      const codes = [...new Set(allFindings.filter(f => f.batch === batch || items.some(i => i.from.label === f.label)).map(f => f.code).filter((c): c is string => !!c))];
      excluded.push({
        batch, stage: "integrity",
        reason: "no sealed admissible evidence for batch; entries are missing, corrupt, or belong to an unsealed capsule",
        labels: [...new Set(items.map(item => item.from.label))],
        codes,
      });
      continue;
    }

    const pieces: { slot: Slot; edition: number; batch: number; payload: Buffer }[] = [];
    const proofs: EntryProof[] = [];
    const readings: ReadingView[] = [];
    let buildFailed: string | undefined;

    for (const item of sealed) {
      const ref = item.from;
      const bytes = sourceBytes.get(ref.label);
      if (!bytes) { buildFailed = "source capsule missing: " + ref.label; break; }
      const payload = bytes.subarray(ref.offset, ref.offset + ref.size);
      if (payload.length !== ref.size || hash(payload).subarray(0, 16).toString("hex") !== ref.digest) {
        buildFailed = "evidence extent digest mismatch: " + ref.label + "#" + ref.offset;
        break;
      }
      proofs.push({
        slot: ref.slot, edition: ref.edition, batch: item.batch,
        label: ref.label, serial: ref.serial, offset: ref.offset, size: ref.size, digest: ref.digest,
      });
      pieces.push({ slot: ref.slot, edition: ref.edition, batch: item.batch, payload });
      if (item.value.slot === "check") {
        const check = item.value as Check;
        const reading: Reading = check.reading ?? { digits: String(check.measured), scale: 0, unit: "" };
        readings.push({
          first: check.first, last: check.last, mark: check.result, measured: check.measured,
          reading, text: formatReading(reading), raw: payload.toString("base64"),
          proof: proofs.at(-1)!,
        });
      }
    }
    if (buildFailed) {
      excluded.push({ batch, stage: "integrity", reason: buildFailed, labels: [...new Set(sealed.map(i => i.from.label))] });
      continue;
    }

    const compactLabel = cfg.compactPrefix + String(batch);
    if (!LABEL_PATTERN.test(compactLabel) || compactLabel.length > 48) {
      throw new Error("compact capsule label invalid for batch " + batch);
    }
    const serial = COMPACT_SERIAL_BASE + BigInt(batch);
    let compact: Buffer;
    try {
      compact = wrap(serial, pieces);
    } catch (error) {
      excluded.push({ batch, stage: "integrity", reason: (error as Error).message });
      continue;
    }

    const section: BatchDelivery = {
      batch,
      state: decision.state,
      reasons: [...decision.reasons],
      covered: [...decision.covered],
      threshold: decision.thresholdReading ? { ...decision.thresholdReading } : null,
      maximum: decision.maximumReading ? { ...decision.maximumReading } : null,
      readings,
      compactLabel,
      compactSerial: serial.toString(),
      compactDigest: hash(compact).toString("hex"),
      compactSize: compact.length,
      capsule: compact.toString("base64"),
      proofs,
      sealedEntries: sealed.length,
      unsealedEntries: items.length - sealed.length,
    };
    candidates.push({ section, cost: Buffer.byteLength(JSON.stringify(section), "utf8") });
  }

  /* Budget selection: keep priority order, trim the lowest-priority tail until
     the exact serialized file (JSON + newline) fits the cap. */
  let chosen = [...candidates];
  const budgetExcluded = new Map<number, ExcludedScope>();
  const buildPackage = (): OfflinePackage => {
    const included = chosen.map(c => c.section.batch);
    const report: DeliveryReport = {
      capBytes: cfg.capBytes,
      fileBytes: 0,
      compactBytes: chosen.reduce((n, c) => n + c.section.compactSize, 0),
      includedBatches: included,
      complete: false,
      excluded: [
        ...excluded,
        ...targets.filter(b => budgetExcluded.has(b)).map(b => budgetExcluded.get(b)!),
      ].sort((a, b) => a.batch - b.batch || a.stage.localeCompare(b.stage)),
      reconciliation,
      findings,
      findingsTruncated,
    };
    report.complete = report.excluded.length === 0 && included.length === targets.length;
    const pkg: OfflinePackage = {
      format: OFFLINE_FORMAT,
      ...(config.site !== undefined ? { site: config.site } : {}),
      issuedAt: cfg.issuedAt,
      capBytes: cfg.capBytes,
      batches: chosen.map(c => c.section),
      report,
      digest: "",
    };
    return sealPackage(pkg);
  };

  let pkg = buildPackage();
  while (pkg.report.fileBytes > cfg.capBytes && chosen.length > 0) {
    const dropped = chosen.pop()!;
    budgetExcluded.set(dropped.section.batch, {
      batch: dropped.section.batch,
      stage: "budget",
      reason: `package cap ${cfg.capBytes} bytes cannot hold batch evidence (section ${dropped.cost} bytes, compact capsule ${dropped.section.compactSize} bytes)`,
      neededBytes: dropped.cost,
      compactSize: dropped.section.compactSize,
      labels: [dropped.section.compactLabel],
      codes: [],
    });
    pkg = buildPackage();
  }
  if (pkg.report.fileBytes > cfg.capBytes) {
    throw new Error(`offline delivery envelope itself exceeds the ${cfg.capBytes}-byte cap`);
  }
  return pkg;
}

/* ------------------------------------------------------------------ */
/* opener (fully offline re-verification)                              */
/* ------------------------------------------------------------------ */

export function openOfflineDelivery(raw: unknown, site?: string): DeliveryReceipt {
  const empty: DeliveryReceipt = {
    ok: false, complete: false, capBytes: 0, digest: "",
    verified: [], included: [], excluded: [], reconciliation: [], findings: [],
  };
  try {
    if (!raw || typeof raw !== "object") return { ...empty, reason: "delivery package is not an object" };
    const pkg = raw as OfflinePackage;
    if (pkg.format !== OFFLINE_FORMAT || !DIGEST_PATTERN.test(pkg.digest) ||
      !Number.isSafeInteger(pkg.capBytes) || pkg.capBytes < MIN_DELIVERY_CAP ||
      !Array.isArray(pkg.batches) || pkg.batches.length > MAX_DELIVERY_BATCHES ||
      !pkg.report || !Array.isArray(pkg.report.excluded)) {
      return { ...empty, reason: "delivery format or directory differs" };
    }
    if (site !== undefined && pkg.site !== site) {
      return { ...empty, capBytes: pkg.capBytes, digest: pkg.digest, reason: "destination site differs" };
    }
    if (packageDigest(pkg) !== pkg.digest) {
      return { ...empty, capBytes: pkg.capBytes, digest: pkg.digest, reason: "package digest differs" };
    }

    const compactCapsules: Capsule[] = [];
    for (const section of pkg.batches) {
      if (!section || !LABEL_PATTERN.test(section.compactLabel) || !DIGEST_PATTERN.test(section.compactDigest) ||
        !Number.isSafeInteger(section.compactSize) || section.compactSize < 24) {
        return { ...empty, capBytes: pkg.capBytes, digest: pkg.digest, reason: "compact batch directory invalid" };
      }
      const body = strictBase64(section.capsule, section.compactSize, section.compactDigest);
      if (!body) return { ...empty, capBytes: pkg.capBytes, digest: pkg.digest, reason: `compact capsule damaged: ${section.compactLabel}` };
      const indexed = index(body);
      if (!indexed.closed) {
        return { ...empty, capBytes: pkg.capBytes, digest: pkg.digest, reason: `compact capsule not sealed: ${section.compactLabel}` };
      }
      compactCapsules.push({ label: section.compactLabel, bytes: body });
      for (const proof of section.proofs) {
        const match = indexed.entries.some(entry =>
          entry.fingerprint === proof.digest && entry.slot === proof.slot && entry.edition === proof.edition &&
          entry.batch === proof.batch && entry.size === proof.size);
        if (!match) {
          return { ...empty, capBytes: pkg.capBytes, digest: pkg.digest, reason: `provenance entry missing in compact capsule: ${section.compactLabel}#${proof.offset}` };
        }
      }
    }

    // Replay the compact evidence exactly as the desk would, then compare the
    // reproduced conclusions with the signed manifest sections.
    const replayResult = review(compactCapsules);
    const reproduced = new Map(replayResult.batches.map(row => [row.trace.number, row.decision]));
    const verified: DeliveryReceipt["verified"] = [];
    for (const section of pkg.batches) {
      const decision = reproduced.get(section.batch);
      if (!decision || decision.state !== section.state ||
        JSON.stringify([...decision.covered].sort((a, b) => a - b)) !== JSON.stringify([...section.covered].sort((a, b) => a - b)) ||
        JSON.stringify(decision.reasons) !== JSON.stringify(section.reasons)) {
        return {
          ...empty, capBytes: pkg.capBytes, digest: pkg.digest,
          reason: `replayed conclusion differs for batch ${section.batch}`,
        };
      }
      for (const view of section.readings) {
        try {
          const entry = { slot: view.proof.slot, edition: view.proof.edition, batch: view.proof.batch, offset: view.proof.offset, size: view.proof.size, fingerprint: view.proof.digest };
          const decoded = decode(entry, Buffer.from(view.raw, "base64")) as Check;
          if (decoded.slot !== "check" || formatReading(decoded.reading ?? { digits: String(decoded.measured), scale: 0, unit: "" }) !== view.text) {
            return { ...empty, capBytes: pkg.capBytes, digest: pkg.digest, reason: `original reading text mismatch for batch ${section.batch}` };
          }
        } catch (error) {
          return { ...empty, capBytes: pkg.capBytes, digest: pkg.digest, reason: `cannot decode original reading for batch ${section.batch}: ${(error as Error).message}` };
        }
      }
      verified.push({
        batch: section.batch, state: section.state,
        readings: section.readings.map(view => ({ interval: `${view.first}-${view.last}`, text: view.text, unit: view.reading.unit })),
      });
    }

    return {
      ok: true,
      complete: pkg.report.complete,
      ...(site !== undefined ? { site } : pkg.site !== undefined ? { site: pkg.site } : {}),
      capBytes: pkg.capBytes,
      digest: pkg.digest,
      verified,
      included: pkg.report.includedBatches,
      excluded: pkg.report.excluded,
      reconciliation: pkg.report.reconciliation,
      findings: pkg.report.findings,
    };
  } catch (error) {
    return { ...empty, reason: (error as Error).message };
  }
}

/* Convenience aliases for callers that prefer the pack/open vocabulary. */
export const packOfflineDelivery = buildOfflineDelivery;
export const openOfflinePackage = openOfflineDelivery;
