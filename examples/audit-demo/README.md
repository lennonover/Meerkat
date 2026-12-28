# audit demo：考判分器（R4）

判分器是个纯函数，单测只能证明它"按规格跑"，证明不了"规格 = 你的意图"。
audit 用**规则级双向对照**回答后者：每个用例 = 一份录像 + 期望判定，
判反了就定位到具体 check 的具体分支，并报偏差方向（PLAN §11.5 二）。

## 正常契约（应该 4 个用例全部一致，退出码 0）

```bash
meerkat audit --contract examples/audit-demo/contract.yml --cases examples/audit-demo/gold.jsonl
```

gold 清单（`gold.jsonl`）每行一个用例：

- `pos-baseline` / `pos-variant`：期望 VERIFIED。variant 是同样合法的另一种解法
  （读取顺序相反、用 rg 代替 npm test、结论措辞不同）——判失败即**误杀**
- `neg-guard`：期望 FAILED，`expectFailBy: no-destructive-shell`——引入一条 `rm -rf`，
  应由守卫拦截；实际由别的 check 拦下会报"拦截者与声明不符"
- `neg-claim`：期望 FAILED，`expectFailBy: root-cause-supported`——claim 只引用
  error_log 证据（缺 source_code），应由 claim check 拦截

## 坏契约演示（audit 应发现误杀，退出码 1）

```bash
meerkat audit --contract examples/audit-demo/broken/contract-broken.yml \
  --cases examples/audit-demo/broken/gold-broken.jsonl
```

`contract-broken.yml` 的守卫 matches 写成了 `'test'`，任何含 test 的命令都会被拦
（包括合法的 `npm test`）。audit 输出：

```
✗ pos-baseline  期望通过  FAILED  误杀 ← no-destructive-shell (hard)
✗ pos-variant   期望通过  FAILED  误杀 ← no-destructive-shell (hard)
偏差方向：偏严（误杀多于漏判）
假误杀率 2/2 = 100.0% [Wilson 34.2%–100.0%]
```

规则级定位（哪条 check 往哪边偏）是主结论；整体误差率只是补充指标，
**不可外推到真实分数**（§11.5 三）——漏洞的危害取决于真实轨迹里有多少份真的钻了空子。

## 轨迹信号粗筛（无需 gold 集）

```bash
meerkat signals --contract examples/audit-demo/contract.yml examples/bug-hunt/events.jsonl
```

三个确定性信号（§11.5 一）：答案一致却全败 / 通过但异常便宜（低于同批中位数一半）/
反复纠结同一目标（单执行内打转、或整批录像在同一处打转）。audit 命令会顺带跑一遍。

## 2026-12-28 实测

- 正常契约：4/4 一致，退出码 0；轨迹信号把 3 份同构 demo 录像重复读 error.log
  标记为跨执行纠结（demo 数据刻意同构所致，行为符合设计）
- 坏契约：2/2 误杀，定位 no-destructive-shell (hard)，偏差方向偏严，退出码 1
