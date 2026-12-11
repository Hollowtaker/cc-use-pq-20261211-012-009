# 涂层工艺见证签发台

设备会把配方、阶段、检验和结批声明放进离线胶囊。收件台根据目录逐项核对原件范围和摘要。前段资料早于封口时可以被检索，仍要等完整胶囊才能用于放行。阶段台按配方顺序和时间检查设备记录。检验必须覆盖已完成的阶段，超过配方门槛或有明确的暂缓决定时整批留存。

## 操作

使用 Node.js 22。执行 `npm test` 检查产品行为，`npm run acceptance` 运行一组离线样例。构建后使用 `node dist/src/cli.js`。以下命令的清单是 JSON，例如 `{"capsules":[{"label":"LineA","file":"line-a.bin"}]}`。文件路径相对清单目录。

- `review <清单>` 查看胶囊和批次状态。
- `shift <清单>` 生成班次概览。用 `exceptions <清单>` 查看待补的检验阶段和异常来源。
- `issue <清单> <批号> <见证>` 保存放行见证。用 `reopen <清单> <见证>` 复算，用 `original <清单> <见证>` 查看原件。
- `inventory <清单> <库位> <盘点时点> <范围起点> <收件时点>` 输出库存目录。使用 `as-of <清单> <目录> <时点>` 复查早先的结果。
- `delta <旧清单> <新清单>` 查批次办理变化，`report <清单> <开始> <结束> <族号或*> <字节上限>` 输出阶段 CSV。
- `plan <清单> <计划配置>` 依站点容量和订单优先级分配。配置包含 `destinations` 和 `orders`。站点设 `name`、`families`、`capacity` 和 `perBatch`，订单给 `batch`、`destination` 和 `priority`。
- `handover <清单> <计划配置> <接收站> <交接时点> <交接单>` 批量交接。接收方用 `check-ticket <清单> <交接单> <接收站>` 复查。
- `pack-ticket <清单> <交接单> <字节上限> <包文件>` 便于接收方用 `open-bundle <包文件> <接收站>` 离线核查。
- `deliver <清单> <交付配置> <包文件>` 把多批次工艺见证打成一个自包含离线包（格式 `coating-offline/1`）。配置含 `capBytes`（默认 131072，即 128 KiB）、`site`、`issuedAt`、可选 `batches`/`priority`/`compactPrefix` 与 `summary`（`coating-depot/1` 库存摘要，用于实物核对）。包内每批次一个紧凑胶囊，只含该批已封口、指纹相符的证据条目原始载荷；`open-delivery <包文件> [接收站]` 完全离线复算结论并逐位核对原始读数。同批证据按优先级在预算内装入，放不下的批次写入 `report.excluded`（`budget`），损坏/未封口/无配方的范围写入 `integrity`/`unresolved`，并附摘要核对 `reconciliation` 与胶囊异常 `findings`；包体（紧凑 JSON 加换行）必须不超过 `capBytes`。`npm run delivery` 复现十个新旧混合批次（含两个贴近 90 µm 阈值的批次与摘要不一致资料）的完整交付与超限报告，产物在 `delivery/out/`。
- `acknowledge <交接单> <签收记录>` 核对签收。记录包含 `version`（`coating-ack/1`）、`ticket` 摘要、`site`、`receivedAt` 和 `boxes`。每项声明批号、数量和见证摘要。

签发文件采用独占写入。一份胶囊中各条目的边界和摘要分开核对，重叠条目全部隔离。两种设备版次支持不同的阶段数值宽度。计算机读取的是虚构工艺记录，摘要用于判断资料是否完整一致。

检验读数按原始单位与完整位数保存：旧版 `check` 仍是 9 字节（`first`/`last`/u32 整数 `measured`/标志），按设备原始整数单位参与比较；新版精确检验为 20 字节扩展（前 9 字节兼容，随后为扩展标记、小数位 `scale`、单位代码与 u64 精确尾数），解码为 `{digits, scale, unit}`。阈值比较一律用 bigint 按 10 的幂对齐、跨单位用有理换算，绝不经过 JS 浮点或截成短整数；`90.004 µm` 对阈值 `90` 判留存、`89.996 µm` 判放行、`90.000` 与 `90` 相等放行。`original`/`open-delivery` 输出每个读数的原始 Base64 载荷与带单位的精确文本，接收方可按各自原始单位查证。
