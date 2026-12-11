/**
 * Offline delivery acceptance scenario for pq-20261211-012-009.
 *
 * Builds a mixed old/new ten-batch material set with summary inconsistencies,
 * verifies the two threshold-near batches with exact original-unit arithmetic,
 * packs the offline delivery under a hard 128 KiB budget, opens it off-line,
 * and demonstrates the explicit undeliverable-scope report for a tighter cap.
 *
 * Run: npm run delivery  (after npm run build)
 */
import { mkdir, writeFile, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildOfflineDelivery, openOfflineDelivery, type OfflinePackage } from "../src/delivery/offline.js";
import { review } from "../src/dispatch/witness.js";
import { buildTenBatchScenario, BATCHES, NEAR_OVER, NEAR_UNDER } from "../tests/offline-case.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const scenarioDir = join(root, "delivery", "scenario");
const outDir = join(root, "delivery", "out");
const ISSUED_AT = 1_796_990_400_000; // 2026-12-11T12:00:00Z
const FULL_CAP = 128 * 1024;
const PARTIAL_CAP = 6144;

async function writeJson(path: string, value: unknown, pretty = false): Promise<number> {
  const text = pretty ? JSON.stringify(value, null, 2) + "\n" : JSON.stringify(value) + "\n";
  await writeFile(path, text);
  return Buffer.byteLength(text);
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error("acceptance assertion failed: " + message);
}

const scenario = buildTenBatchScenario();
await mkdir(join(scenarioDir, "capsules"), { recursive: true });
await mkdir(outDir, { recursive: true });

// Persist the physical capsule material and the manifest exactly as the CLI loads it.
for (const file of scenario.files) {
  await writeFile(join(scenarioDir, "capsules", file.label + ".bin"), file.bytes);
}
await writeJson(join(scenarioDir, "manifest.json"), scenario.manifest, true);
await writeJson(join(scenarioDir, "summary.json"), scenario.summary, true);

const fullConfig = {
  capBytes: FULL_CAP,
  site: "ReceivingDesk",
  issuedAt: ISSUED_AT,
  summary: scenario.summary,
};
await writeJson(join(scenarioDir, "delivery-config.json"), fullConfig, true);

const full: OfflinePackage = buildOfflineDelivery(scenario.capsules, fullConfig);
const fullPath = join(outDir, "offline-package.json");
const fullWritten = await writeJson(fullPath, full);
const fullStat = await stat(fullPath);
assert(fullWritten === full.report.fileBytes, "package byte accounting must match serialization");
assert(fullStat.size === full.report.fileBytes, "on-disk package size must equal report");
assert(full.report.fileBytes <= FULL_CAP, `full package ${full.report.fileBytes} exceeds 128 KiB`);
assert(full.batches.length === 10, "all ten batches must be packaged");
assert(full.report.complete, "full delivery must be complete");

const fullReceipt = openOfflineDelivery(structuredClone(full), "ReceivingDesk");
assert(fullReceipt.ok, fullReceipt.reason ?? "full package must open");
assert(fullReceipt.complete, "full receipt must be complete");
await writeJson(join(outDir, "open-receipt.json"), fullReceipt, true);

// Extract the per-batch compact capsules as standalone CCT1 files so a receiver
// can also open them with the regular review/original tooling.
const compactDir = join(outDir, "compact");
await mkdir(compactDir, { recursive: true });
const compactManifest = { capsules: [] as { label: string; file: string }[] };
for (const section of full.batches) {
  const bin = Buffer.from(section.capsule, "base64");
  assert(bin.length === section.compactSize && createHash("sha256").update(bin).digest("hex") === section.compactDigest,
    "compact capsule extraction must match digest");
  await writeFile(join(compactDir, section.compactLabel + ".bin"), bin);
  compactManifest.capsules.push({ label: section.compactLabel, file: "compact/" + section.compactLabel + ".bin" });
}
await writeJson(join(outDir, "compact-manifest.json"), compactManifest, true);

// Tighter budget on the same ten batches: a valid partial package plus scope report.
const partial = buildOfflineDelivery(scenario.capsules, {
  capBytes: PARTIAL_CAP, site: "ReceivingDesk", issuedAt: ISSUED_AT, summary: scenario.summary,
});
const partialPath = join(outDir, "offline-partial.json");
await writeJson(partialPath, partial);
assert(partial.report.fileBytes <= PARTIAL_CAP, "partial package must respect its cap");
assert(partial.report.excluded.some(row => row.stage === "budget"), "partial run must report budget exclusions");
const partialReceipt = openOfflineDelivery(structuredClone(partial), "ReceivingDesk");
assert(partialReceipt.ok, partialReceipt.reason ?? "partial package must still open authentically");
await writeJson(join(outDir, "partial-receipt.json"), partialReceipt, true);
await writeJson(join(outDir, "delivery-report.json"), {
  full: {
    path: "delivery/out/offline-package.json",
    fileBytes: full.report.fileBytes,
    capBytes: FULL_CAP,
    includedBatches: full.report.includedBatches,
    complete: full.report.complete,
  },
  partial: {
    path: "delivery/out/offline-partial.json",
    fileBytes: partial.report.fileBytes,
    capBytes: PARTIAL_CAP,
    includedBatches: partial.report.includedBatches,
    excluded: partial.report.excluded,
  },
  reconciliation: full.report.reconciliation,
  findings: full.report.findings,
}, true);

// Human-readable Chinese report.
const reviewed = review(scenario.capsules);
const decisions = new Map(reviewed.batches.map(row => [row.trace.number, row.decision]));
const sections = new Map(full.batches.map(section => [section.batch, section]));
const lines: string[] = [];
lines.push("# 十批次混合工艺见证离线交付核对报告");
lines.push("");
lines.push(`- 生成时点（固定）：${new Date(ISSUED_AT).toISOString()}`);
lines.push(`- 完整离线包：\`delivery/out/offline-package.json\`，实际 ${full.report.fileBytes} 字节（上限 131072 = 128 KiB，余量 ${FULL_CAP - full.report.fileBytes} 字节）`);
lines.push(`- 接收站：ReceivingDesk；包摘要：\`${full.digest}\``);
lines.push(`- 资料：4 个胶囊、10 个批次；旧版（edition 1，9 字节整数检验）与新版（edition 2，20 字节带刻度/单位精确检验）混合。`);
lines.push("");
lines.push("## 靠近放行阈值的两个批次（阈值 90 µm，严格超过才留存）");
for (const batch of [NEAR_UNDER, NEAR_OVER]) {
  const decision = decisions.get(batch)!;
  const section = sections.get(batch)!;
  const reading = section.readings[0]!;
  lines.push(`### 批次 ${batch} —— 结论：${decision.state === "accepted" ? "放行 accepted" : "留存 held"}`);
  lines.push("");
  lines.push(`- 原件读数（原始单位、完整位数）：**${reading.text}**（线内粗整数视图 \`measured=${reading.measured}\`，设备自报标记 \`${reading.mark}\`）`);
  lines.push(`- 精确比对：${reading.reading.digits}/${10n ** BigInt(reading.reading.scale)} ${reading.reading.unit || "标称单位"} 对阈值 90 → ${decision.state === "accepted" ? "未超过，放行" : "超过，整批留存"}`);
  lines.push(`- 判定理由：${decision.reasons.length ? decision.reasons.join("；") : "全部阶段覆盖且检验通过"}`);
  lines.push(`- 原始载荷 Base64（${reading.raw.length} 字符）与定位：\`${reading.proof.label}\` @${reading.proof.offset}/${reading.proof.size}，摘要前缀 \`${reading.proof.digest.slice(0, 16)}\``);
  if (batch === NEAR_OVER) {
    lines.push("- 关键陷阱：若把 90.004 µm 直接压成短整数 90，旧规则 \`90 > 90\` 为假，会错误放行；本台用 bigint 精确比较得出留存。");
  } else {
    lines.push("- 关键陷阱：89.996 µm 不得经浮点或四舍五入改写；精确比较确认低于 90.000，放行。");
  }
  lines.push("");
}
lines.push("## 十个批次结论总表");
lines.push("");
lines.push("| 批次 | 结论 | 关键原始读数 | 说明 |");
lines.push("| --- | --- | --- | --- |");
for (const batch of BATCHES) {
  const decision = decisions.get(batch)!;
  const section = sections.get(batch)!;
  const readingsText = section.readings.map(view => view.text).join("<br>") || "（无封闭检验条目）";
  const note = decision.reasons.join("；").replace(/\|/g, "\\|") || "证据完整，覆盖全部阶段";
  lines.push(`| ${batch} | ${decision.state} | ${readingsText.replace(/\|/g, "\\|")} | ${note} |`);
}
lines.push("");
lines.push("## 摘要不一致核对（实物字节 vs 库存摘要）");
lines.push("");
for (const row of full.report.reconciliation) {
  lines.push(`- \`${row.label}\`：${row.status}${row.detail ? `（${row.detail}）` : ""}`);
}
lines.push("");
lines.push("其中 NewLineA 的摘要摘要值被改动、OldLineB 的登记字节数被改动；交付以胶囊实物的目录指纹与整体哈希为准，差异在此明确报告，不影响十个批次证据的逐字节封装。");
lines.push("2408 的结批金额摘要（63）与阶段合计（60）不一致、2410 存在两份冲突的封闭配方摘要：两者均按既有规则判 held，并把全部封闭条目原样打入各自紧凑胶囊供接收方复算。");
lines.push("");
lines.push("## 固定体积超限情形：无法交付范围");
lines.push("");
lines.push(`以 ${PARTIAL_CAP} 字节（${PARTIAL_CAP / 1024} KiB）为上限重排同一批资料，实际包体 ${partial.report.fileBytes} 字节，纳入 ${partial.report.includedBatches.length} 个批次：[${partial.report.includedBatches.join(", ")}]。`);
lines.push("");
lines.push("明确未纳入的范围：");
for (const row of partial.report.excluded) {
  lines.push(`- 批次 ${row.batch}（${row.stage}）：${row.reason}${row.neededBytes ? `；该批次紧凑段约 ${row.neededBytes} 字节` : ""}`);
}
lines.push("");
lines.push("接收方可用 `node dist/src/cli.js open-delivery delivery/out/offline-package.json ReceivingDesk` 离线复查完整包；部分包用 `open-delivery delivery/out/offline-partial.json` 复查。");
lines.push("");
lines.push("每批次的紧凑胶囊已原样导出到 `delivery/out/compact/CB-<批号>.bin`，清单见 `delivery/out/compact-manifest.json`，可直接用 `node dist/src/cli.js review delivery/out/compact-manifest.json` 逐胶囊核对，或用 `original` 配合见证查看原始载荷。");
await writeFile(join(outDir, "REPORT.md"), lines.join("\n") + "\n");

console.log(JSON.stringify({
  full: {
    fileBytes: full.report.fileBytes, capBytes: FULL_CAP,
    included: full.report.includedBatches, complete: full.report.complete, digest: full.digest,
    decisions: Object.fromEntries(BATCHES.map(batch => [batch, decisions.get(batch)!.state])),
    near: {
      [NEAR_UNDER]: { state: decisions.get(NEAR_UNDER)!.state, reading: sections.get(NEAR_UNDER)!.readings[0]!.text },
      [NEAR_OVER]: { state: decisions.get(NEAR_OVER)!.state, reading: sections.get(NEAR_OVER)!.readings[0]!.text },
    },
    reconciliation: full.report.reconciliation.map(row => [row.label, row.status]),
  },
  partial: {
    fileBytes: partial.report.fileBytes, capBytes: PARTIAL_CAP,
    included: partial.report.includedBatches,
    excluded: partial.report.excluded.map(row => ({ batch: row.batch, stage: row.stage })),
    opens: partialReceipt.ok,
  },
  artifacts: ["delivery/out/offline-package.json", "delivery/out/offline-partial.json", "delivery/out/compact-manifest.json", "delivery/out/REPORT.md"],
}, null, 2));
