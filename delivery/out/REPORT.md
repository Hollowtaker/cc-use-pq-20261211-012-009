# 十批次混合工艺见证离线交付核对报告

- 生成时点（固定）：2026-12-11T12:00:00.000Z
- 完整离线包：`delivery/out/offline-package.json`，实际 18784 字节（上限 131072 = 128 KiB，余量 112288 字节）
- 接收站：ReceivingDesk；包摘要：`bf352a8c90dd56275730a0c6f4fa2c9b919fc546ccb809c8363df7a6627833fd`
- 资料：4 个胶囊、10 个批次；旧版（edition 1，9 字节整数检验）与新版（edition 2，20 字节带刻度/单位精确检验）混合。

## 靠近放行阈值的两个批次（阈值 90 µm，严格超过才留存）
### 批次 2404 —— 结论：放行 accepted

- 原件读数（原始单位、完整位数）：**89.996 µm**（线内粗整数视图 `measured=89`，设备自报标记 `accept`）
- 精确比对：89996/1000 um 对阈值 90 → 未超过，放行
- 判定理由：全部阶段覆盖且检验通过
- 原始载荷 Base64（28 字符）与定位：`NewLineA` @389/20，摘要前缀 `4a408528c8c53fbb`
- 关键陷阱：89.996 µm 不得经浮点或四舍五入改写；精确比较确认低于 90.000，放行。

### 批次 2405 —— 结论：留存 held

- 原件读数（原始单位、完整位数）：**90.004 µm**（线内粗整数视图 `measured=90`，设备自报标记 `accept`）
- 精确比对：90004/1000 um 对阈值 90 → 超过，整批留存
- 判定理由：inspection did not clear 1–2；inspection does not cover all stages
- 原始载荷 Base64（28 字符）与定位：`NewLineA` @462/20，摘要前缀 `eb3ca8b2f72e733b`
- 关键陷阱：若把 90.004 µm 直接压成短整数 90，旧规则 `90 > 90` 为假，会错误放行；本台用 bigint 精确比较得出留存。

## 十个批次结论总表

| 批次 | 结论 | 关键原始读数 | 说明 |
| --- | --- | --- | --- |
| 2401 | accepted | 81 | 证据完整，覆盖全部阶段 |
| 2402 | accepted | 88 | 证据完整，覆盖全部阶段 |
| 2403 | accepted | 90 | 证据完整，覆盖全部阶段 |
| 2404 | accepted | 89.996 µm | 证据完整，覆盖全部阶段 |
| 2405 | held | 90.004 µm | inspection did not clear 1–2；inspection does not cover all stages |
| 2406 | accepted | 88.500 µm | 证据完整，覆盖全部阶段 |
| 2407 | held | 92 | inspection did not clear 1–2；inspection does not cover all stages |
| 2408 | held | 80 | declared total differs from replay |
| 2409 | held | 91.250 µm | inspection did not clear 1–2；inspection does not cover all stages |
| 2410 | held | 86 | missing or conflicting closed recipe |

## 摘要不一致核对（实物字节 vs 库存摘要）

- `NewLineA`：digest（summary digest differs from capsule material hash）
- `NewLineB`：match
- `OldLineA`：match
- `OldLineB`：size（summary 542 != actual 529）

其中 NewLineA 的摘要摘要值被改动、OldLineB 的登记字节数被改动；交付以胶囊实物的目录指纹与整体哈希为准，差异在此明确报告，不影响十个批次证据的逐字节封装。
2408 的结批金额摘要（63）与阶段合计（60）不一致、2410 存在两份冲突的封闭配方摘要：两者均按既有规则判 held，并把全部封闭条目原样打入各自紧凑胶囊供接收方复算。

## 固定体积超限情形：无法交付范围

以 6144 字节（6 KiB）为上限重排同一批资料，实际包体 5890 字节，纳入 2 个批次：[2401, 2402]。

明确未纳入的范围：
- 批次 2403（budget）：package cap 6144 bytes cannot hold batch evidence (section 1751 bytes, compact capsule 262 bytes)；该批次紧凑段约 1751 字节
- 批次 2404（budget）：package cap 6144 bytes cannot hold batch evidence (section 1799 bytes, compact capsule 273 bytes)；该批次紧凑段约 1799 字节
- 批次 2405（budget）：package cap 6144 bytes cannot hold batch evidence (section 1827 bytes, compact capsule 273 bytes)；该批次紧凑段约 1827 字节
- 批次 2406（budget）：package cap 6144 bytes cannot hold batch evidence (section 1811 bytes, compact capsule 281 bytes)；该批次紧凑段约 1811 字节
- 批次 2407（budget）：package cap 6144 bytes cannot hold batch evidence (section 1784 bytes, compact capsule 262 bytes)；该批次紧凑段约 1784 字节
- 批次 2408（budget）：package cap 6144 bytes cannot hold batch evidence (section 1783 bytes, compact capsule 262 bytes)；该批次紧凑段约 1783 字节
- 批次 2409（budget）：package cap 6144 bytes cannot hold batch evidence (section 1839 bytes, compact capsule 281 bytes)；该批次紧凑段约 1839 字节
- 批次 2410（budget）：package cap 6144 bytes cannot hold batch evidence (section 1926 bytes, compact capsule 307 bytes)；该批次紧凑段约 1926 字节

接收方可用 `node dist/src/cli.js open-delivery delivery/out/offline-package.json ReceivingDesk` 离线复查完整包；部分包用 `open-delivery delivery/out/offline-partial.json` 复查。

每批次的紧凑胶囊已原样导出到 `delivery/out/compact/CB-<批号>.bin`，清单见 `delivery/out/compact-manifest.json`，可直接用 `node dist/src/cli.js review delivery/out/compact-manifest.json` 逐胶囊核对，或用 `original` 配合见证查看原始载荷。
