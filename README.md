# 展签来源复核台

离线检查采用合成资料的展位、样品、准用范围与展签。在展会上可用于归档演示。样例不表示真实产品、许可或认证。

```sh
npm ci
npm run build
npm test
npm run acceptance
npm start -- encode --scope samples/scope.json --entries samples/entries.json --output /tmp/exhibit.seq
npm start -- review --scope samples/scope.json --file /tmp/exhibit.seq --request samples/request.json
```

源文件采用 UTF-8 JSON 文本序列。每条以 ASCII RS（0x1e）开头，紧接 JSON 对象，外部以 LF 结束。允许对象内部换行。原文范围是从零起算的半开区间。外层对象严格解析，重复键、无效文字、序列中断保留源位置，单条最大 64 KiB。

批次由 open、样品或撤样记录、seal 或 abandon 组成。封口计数须与实际记录一致；未封口的材料不能加入台账。新批次日期按已确认收件顺序递增或相等，来源版次递增。重传的内容需与已接收批次相同。样品记录注明来源、展位、产区、批号、重量及约定的多语称谓。只有合法来件才能生成展卡，撤样不擦除历史依据。

可用 `compare --widths 1,83,4096` 复算不同读取边界。`inspect --salvage yes` 排查坏尾，不能用于正式签样。`seal` 将完整展签保存到新路径，`verify` 可核对原输入和原许可。查样品用 `lot`，按源字节反查用 `locate`。收件清单通过 `receiving` 核对，均匹配时使用 `close-receiving` 留档。盘点用 `reconcile`，按日期对照及现场查询可使用 `changes`、`tour` 等，运行 `npm start -- --help` 查看命令。

## 临场限用通知

供应方可以用临场通知临时缩小准用范围。通知与声明流使用同一种 UTF-8 JSON 文本序列（RS 分帧，单条不超过 64 KiB），也接受整份 JSON 文档（通知数组或 `{"notices":[...]}`）。每条通知只在三个维度上收窄：半开日期区间 `[from, until)`、展厅 `hall`（该展厅下全部展位）、部分批号 `lots`（至少一个批号），并带唯一 `id`：

```json
{"type":"restrict","id":"N-EAST-B","hall":"East","from":"2026-12-09","until":"2026-12-11","lots":["E1","E2"]}
```

撤回某份通知用 `{"type":"release","id":"N-EAST-A"}` 记录（序列中按到达顺序生效；同一编号同内容重传幂等，内容变化拒绝）。多份通知同时命中同一签时取并集，`blockedBy` 列出全部有效通知；撤回其中一份只移除它自己的命中，仍被另一份有效通知覆盖的场次继续停止，其余场次按自己有效的准用与领签状态办理。

柜台办理入口：

- `restrictions --scope scope.json --file exhibit.seq --restrictions notices.json`：只查看当前有效通知板（规范摘要、有效/撤回编号、来件完整性）。命令别名 `restrict`、`notices`、`halt`；选项别名 `--notices`、`--limits`。
- 加 `--request evening.json`：对新场次申请给出每个展位/展厅的 `decision`（`stopped`/`partial`/`running`）、必须停止与可继续的签及命中通知。
- 加 `--certificate evening-proof.json`：对已经预发并封存的晚场签逐张复算当前去留；证书先经 `verify` 原样查证，再叠加当前通知判定。
- 再加 `--prior-restrictions before.json`（或 `--prior-notices`）：输出撤回前后的 `changes`，以及 `reissue`（仅由停止转为可签、需要重新办理的预发签）和 `stillStopped`（仍被其他有效通知挡住的签）。
- `compare-notices --restrictions notices.seq --widths 1,83,4096`：在不同读取分块下复算通知板摘要、有效/撤回编号，`same:true` 才一致。

`review`、`seal`、`verify`、`sessions`、`tour`、`density`、`products`、`inspection`、`print`、`print-selected` 均可带 `--restrictions`。命中通知的样品在复核中记为 `restricted` 持留（带 `blockedBy`），不进入可签清单；`seal` 的回执新增 `restrictions` 绑定（通知规范摘要加每条通知的字节佐证快照），`verify` 按证书自带的签发时快照复算。早场已展出的凭据若签发时没有限用绑定（`restrictions:null` 或初版无该字段），即使现在加载了新通知，`verify` 仍按签发时的输入、许可与卡片证据原样复算通过；用 `verify --restrictions` 还会核对当前通知与签发绑定是否一致。

通知未收齐（截断、坏 JSON 或坏尾）时，`restrictions` 查询默认降级：坏尾之前已完整收到的通知照常生效，残缺的整份通知不启用，并在 `collection.failure` 中保留错误码与源位置；若唯一的限用记录残缺，则没有任何通知生效，仍按此前 `scope.json` 核准的范围办理。正式签发路径（`review`/`seal` 带 `--restrictions`）保持严格，通知不完整直接报错。

`samples/spot/` 是“北厅早场已展出、东西两个合作厅晚场预发、供应方临时限用”的完整合成场景，`samples/spot/README.md` 给出可复制的端到端办理步骤。
