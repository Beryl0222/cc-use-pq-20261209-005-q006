# 临场限用合成场景：北厅早场与两个合作厅晚场

全部资料为合成数据，不表示真实产品、许可或认证。今天按场景设定为 `2026-12-09`。

- `scope.json`：三个展厅。`North`（北厅样品台 `NorthPod`）今早展出 `M1` 山岚茶、`M2` 清溪谷物；`East`（东合作厅 `EastPod`）与 `West`（西合作厅 `WestPod`）各自领到晚场预发签 `E1/E2`、`W1`。
- `entries.json`：三份已封口批次（Board 早场、Guest 东厅晚场、Partner 西厅晚场），用 `encode` 写成 RS 序列。
- `morning.json` / `evening-east.json` / `evening-west.json`：三场申请。
- `notices.json`：供应方临场通知，两份同时管到东厅：`N-EAST-A` 限 `E1`（12-09 当天），`N-EAST-B` 限 `E1,E2`（12-09 至 12-11）。因此东厅晚场必须停止，且 `E1` 同时挂两份通知；西厅与北厅不受影响。
- `notices.before.json` / `notices.after-withdraw-a.json`：撤回 `N-EAST-A` 前后的通知集。撤回后 `E1` 仍被 `N-EAST-B` 覆盖，东厅晚场继续停止，不会重新办理。

## 复现步骤

```sh
npm run build
D=/tmp/spot-demo && mkdir -p "$D"
S="--scope samples/spot/scope.json"

# 1. 来件序列与三份预发/已展出凭据（通知到达之前签发）
node dist/src/cli.js encode $S --entries samples/spot/entries.json --output "$D/exhibit.seq"
node dist/src/cli.js seal $S --file "$D/exhibit.seq" --request samples/spot/morning.json      --output "$D/morning-proof.json"
node dist/src/cli.js seal $S --file "$D/exhibit.seq" --request samples/spot/evening-east.json  --output "$D/east-proof.json"
node dist/src/cli.js seal $S --file "$D/exhibit.seq" --request samples/spot/evening-west.json  --output "$D/west-proof.json"

# 2. 柜台判定：哪一处晚场必须停止
node dist/src/cli.js restrictions $S --file "$D/exhibit.seq" \
  --restrictions samples/spot/notices.json --certificate "$D/east-proof.json"
#   sessions[0].decision = "stopped"；stop = E1(blockedBy N-EAST-A,N-EAST-B)、E2(N-EAST-B)

node dist/src/cli.js restrictions $S --file "$D/exhibit.seq" \
  --restrictions samples/spot/notices.json --certificate "$D/west-proof.json"
#   decision = "running"，W1 继续

# 3. 北厅早场凭据即使在当前限制下仍按签发证据查证
node dist/src/cli.js verify $S --file "$D/exhibit.seq" \
  --certificate "$D/morning-proof.json" --restrictions samples/spot/notices.json
#   valid:true, items:2

# 4. 新场次申请是否触到当前有效限制
node dist/src/cli.js review $S --file "$D/exhibit.seq" \
  --request samples/spot/evening-east.json --restrictions samples/spot/notices.json
#   passing:0；hold: E1/E2 status=restricted 且带 blockedBy

# 5. 撤回 N-EAST-A 后的差分：只列实际变化，仍被 N-EAST-B 挡住的场次不重办
node dist/src/cli.js restrictions $S --file "$D/exhibit.seq" \
  --restrictions samples/spot/notices.after-withdraw-a.json \
  --prior-restrictions samples/spot/notices.before.json \
  --certificate "$D/east-proof.json"
#   changes: E1 blockedBy [N-EAST-A,N-EAST-B] -> [N-EAST-B]；reissue:[]；stillStopped: E1,E2

# 6. 不同分块下通知板一致（可用任意 RS 通知序列替换文件）
node dist/src/cli.js compare-notices --restrictions samples/spot/notices.json \
  --widths 1,83,4096
```

通知流还支持撤回事件：把 `{"type":"release","id":"N-EAST-A"}` 作为一条 RS 记录追加到通知序列即可，`compare-notices` 与 `--chunk 1` 复算结果相同。通知未收齐时，`restrictions` 命令以 `collection.failure` 报告残缺位置并回落到此前核准范围。
