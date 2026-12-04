# 货箱接续软分配算子

这套 TypeScript 算子用来试算到达批次和接续班次的分配，给出指定边际和代价下的货量估计、目标灵敏度及可回查制品。示例使用虚构批次，输出是连续货量估计。

## 运行

```sh
npm run build
npm start -- solve examples/transfer.json /tmp/transfer.json
npm start -- verify /tmp/transfer.json
npm start -- direction examples/transfer.json examples/direction.json /tmp/transfer-direction.json
npm test
npm run acceptance
```

多时段接驳算子另有三个命令（见下文「多时段接驳分配」）：

```sh
npm start -- relay examples/relay.json /tmp/relay-plan.json examples/relay-weight.json
npm start -- relay-cost examples/relay.json examples/relay-cost.json /tmp/relay-cost.json
npm start -- relay-legacy examples/relay.json examples/relay-legacy-bundle.json /tmp/relay-legacy.json
npm start -- relay-verify /tmp/relay-plan.json
```

输入有 `left`、`right`、`arcs`、`features`、`coefficients`、`temperature` 及算例名称。两侧同名编号可用，连接编号在算例内唯一，连接两端组合不重复。只在清单的边上分配。每边代价等于基础代价与特征点积之和；最小化运输代价与熵代价之和，输出记为正值的势以温度缩放。两侧边际按各自相对误差一同核对；小于一单位的边际使用绝对误差。非零输入量最少万分之一单位。结果依稳定编号排序，方向向量也按连接编号的升序。

先通过二部流找能满足边际的可行支撑。结构零与边际为零分别报告。样本中可能有结构零上的较低代价，较低的代价仍无法挪用其他必要的货量。过大的代价差可能让实际正支撑在浮点结果中下溢，此状态保留边际诊断，无法提供有保证的梯度。

`rules` 可提供 `sweeps`、`tolerance`、`visits`、`checkEvery`。一次双侧扫描计四遍数值边访问，包括计算各侧对数和的最大值与指数累加。一项边量核对计一遍。结构预检、报告汇总和参数校对无需占用此数值预算；一般规模受输入上限约束。`checkpoint RUN OUTPUT` 导出断点，请把生成的文件作为下一次 `solve` 的第四个参数，同时提供新运行选项。断点只属于完全相同的边际、允许连接、代价和温度。

## 分析与核对

- `compare` 比较两个已验算的分配制品。连接编号相同但两端变化时单列。
- `audit` 查看分量边际、结构零、数值预算及方向资格。`range` 接受 `{"arcs":["ax"]}`，返回逐条边在可行域的各自上下界。
- `direction` 比较成本方向解析结果、有限差分与转置内积。接收 `costDirection` 及可选的 `seed`、`step`、`solve`、`linear`。
- `adjoint` 接收 `seed` 及可选的 `solve`、`linear`，返回连接及特征方向。被约束抵消的公共特征方向为零。
- `fit` 接收 `observations` 数组，每项含 `arc`、`value`、`weight`，可同时指定系数界限、正则、步长和求解次数。断点可以继续迭代。更改观测或者代价基线后重新拟合。
- `observations` 和 `identify` 接收 `probes`，每条有 `name`、`arcs`、`measured`、`variance`。读数可以缺省成 `null`。共同边的读数在偏差报告中单列，辨识以给定有效观测额外报告局部雅可比的秩。
- `price` 对照不带熵的最小运输代价，核对温度变化的边量响应。`trace` 接受 `low`、`high`、`points`。
- `closures` 接收若干带名称的断边组，分别从相同的未执行计划重新求解。`frontier` 批量比较参数；`select` 对每组结果应用调用方的上下界后保留互不压倒的候选。
- `batch` 在一次可控预算下顺次处理多个独立算例。用 `npm start -- help` 查看所有参数。

核心入口也可通过 `artifact/run`、`support/prepare` 和 `numeric/adjoint` 独立调用，数值求解只依赖本地数据。

## 多时段接驳分配（relay）

`src/relay/` 在原有双侧边量试算之外增加一条融合的时间展开分配链，解决两个接驳区各自试算时把同一批午前到货重复当作可支配供应的问题。同一批货只进入一张网络一次：`始发节点 → 前段车次（容量/代价/到达时段）→ 批次×时段库存 → 等待边（按允许时窗）→ 后段车次（车次容量/代价/发车时段）→ 班次去向`，用确定性最小代价流（`src/relay/mcf.ts`，SPFA 最短路 + 连续增广）求最优分配；晚班目标权重等价于晚班去向边上的负费用。

输入 `examples/relay.json` 的字段：

- `periods`（有序时段，2..12）、`asOf`（当前进度截止时段）；`zones`（接驳区）、`origins`（始发货量）、`destinations`（班次去向，`role` 取 `evening/noon/next/other`，可选 `target/capacity/weight`）。
- `lots`：中站批次。`arrival` 为登记到达时段，`quantity` 为批箱量；`kind:"settled"` 带 `settled:{back,destination,quantity}` 表示午前已交割，数量与去向冻结，锁定车次不进决策网络；`windowFrom/windowTo` 规定允许转出时段，`holdCost` 为跨期等待代价。
- `front`/`back`：前段/后段车次，均带 `zone`、`period`、`capacity`（车次容量）、`cost`；前段边引用 `from` 始发与 `lot` 批次，后段边引用 `destination`。

三种口径在输出中分开：批次台账 `lots[].status` 为 `settled`（已交割/已拿走）、`not-arrived`（到达时段晚于 `asOf`，只作前瞻计划）或 `on-hand`（当期在场可支配）；`periods[]` 给每时段的 `frontArrival`、`settledTaken`、`plannedOut`、`retainedIn/retainedOut`（跨期留存）、车次容量余量；`totals` 汇总 `notArrived/settled/onHand/evening/noon/next/retainedCrossPeriod`。已交割量同时出现在锁定车次行（`locked:true`）、批次 `settled` 与去向 `settledReceived`，任何权重或代价改动都不能移动它。

`relay PROBLEM OUTPUT [REQUEST]` 封存可重放制品（`relay-verify` 核对摘要与重算）；REQUEST 可给 `{"eveningWeight":w,"tolerance":...}`。

连接性诊断：算子同时跑两个旧口径分段试算——`diagnosis.frontTrial`（始发→批次的前段流）与 `diagnosis.backTrialUntimed`（不计时段、批次→全部后段车次容量），再跑融合时间网络的最大流与最小割。若两段各自可配平而连接后某期中转货量不够，`state:"infeasible"`、`shortage` 给出总缺口，`obstructions[]` 逐条说明是哪个批次、哪个时段、哪条车次/时窗边、缺多少箱（例如算例 `examples/relay-gap.json`：前段 10 箱与不限时后段容量 26 都够，但 `L-GAP` 时窗只允许 `noon`，`K-NOON` 容量 6，故 4 箱无法履约）。

`relay-cost PROBLEM REQUEST OUTPUT` 处理分析员的晚班目标权重与前段成本响应。REQUEST（`examples/relay-cost.json`）含 `eveningWeight`、与排序后前段车次对齐的 `direction` 向量、`step`、`sweep:{steps,maxStep}`、`finiteDifferenceStep`，以及 `changes:[{id,capacity?,period?,cost?}]` 形式的前段更改候选和具名 `directions`。每个情景都重算融合计划并过门检：融合可行、无容量违例、守恒残差达标、交割完整，才记 `usable:true` 进入 `eligible`；否则列入 `blocked` 并附断链归因。输出含基准计划、扫描点的晚班/午间/次日量与目标值、中心有限差分（晚班量导数与目标导数）。成本方向在 LP 支撑内是分段线性的，扫描会显示跨断点的阶跃响应；`examples/relay.json` 配 `examples/relay-cost.json`（方向 `[0,1,-1]`，对应 `[F-LATE,F-MAIN,F-ME]`，权重 1）在步长 0.5 时晚班 4、午间 6，步长 1.2 时早到前段变贵、晚到替代车次 `F-ME` 承接晚班，晚班升到 8、午间降到 2；把 `F-LATE` 容量改为 3 的更改被门检拦截（缺口 3，归因 `F-LATE` 最小割）。

`relay-legacy PROBLEM TRIAL OUTPUT` 对账旧的分区边量试算。TRIAL 可以是老 `solve` 算子的封存制品（自动验摘要并重算）、`{kind:"relay-legacy-bundle",trials:[...]}` 束、单个老算例或 `{trials:[{problem,flows}]}` 原始试算。对账只做口径隔离，不把任何旧边流注入新计划：同一批次在多个分区试算中被重复支配列入 `doubleCountedLots`（示例束 `examples/relay-legacy-bundle.json` 中 `L-MAIN` 在 A/B 两区各被计 10，合计 20）；未到货批次 `L-LATE` 的旧流（6）计入 `excluded.notArrivedOutflow`，已交割 `L-DONE` 的旧流（4）计入 `excluded.settledOutflow`；每条旧批次结论都带 `includedInCurrentProgress:false` 与原因，输出恒含 `currentProgressNeverIncludesLegacy:true`。

`tests/relay.test.ts` 用 `node:test` 固定上述算例的时段余量、最终分配、权重响应、成本方向扫描、门检拦截、断链归因、旧试算隔离与 CLI 端到端行为；`npm test` 一并运行。核心 API 也可从 `src/relay/index.ts` 导入（`readRelay/planRelay/runCostResponse/evaluateScenario/reconcileLegacy/sealRelay` 等）。
