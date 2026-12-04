
import {strict as a} from 'node:assert';
import test from 'node:test';
import {spawnSync} from 'node:child_process';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {readRelay, readCostRequest} from '../src/relay/domain.js';
import {planRelay, runCostResponse, evaluateScenario} from '../src/relay/engine.js';
import {reconcileLegacy} from '../src/relay/legacy.js';
import {sealRelay, replayRelay} from '../src/relay/artifact.js';
import * as relayApi from '../src/relay/index.js';

const exampleUrl = (name: string) => new URL('../../examples/' + name, import.meta.url);
function loadExample(name: string): any {
  return JSON.parse(readFileSync(fileURLToPath(exampleUrl(name)), 'utf8'));
}
function close(x: number, y: number, tol = 1e-7) {
  a.ok(Math.abs(x - y) < tol, x + ' 对比 ' + y + '（差 ' + Math.abs(x - y) + '）');
}
function approxRecord(actual: Record<string, number>, expected: Record<string, number>, tol = 1e-7) {
  for (const [k, v] of Object.entries(expected)) close(actual[k] ?? Number.NaN, v, tol);
}

const problem = () => readRelay(loadExample('relay.json'));

test('多时段算子入口与算例校验：稳定编号、交割承诺与非法输入', () => {
  a.equal(typeof relayApi.planRelay, 'function');
  a.equal(typeof relayApi.reconcileLegacy, 'function');
  const p = problem();
  a.equal(p.name, 'zhongzhan-liangban-jingzheng');
  a.deepEqual(p.periods, ['am', 'noon', 'eve', 'next']);
  a.equal(p.asOf, 'am');
  // 连接编号按稳定编号排序，代价方向按此顺序对齐。
  a.deepEqual(p.front.map(f => f.id), ['F-LATE', 'F-MAIN', 'F-ME']);
  a.deepEqual(p.back.map(b => b.id), ['K-AM', 'K-EVE', 'K-NEXT', 'K-NOON']);
  const done = p.lots.find(l => l.id === 'L-DONE')!;
  a.equal(done.kind, 'settled');
  a.deepEqual(done.settled, {back: 'K-AM', destination: 'D-AM', quantity: 4});
  a.throws(() => readRelay({...loadExample('relay.json'), name: 'bad name!'}), /编号无效/);
  a.throws(() => readRelay({...loadExample('relay.json'), asOf: 'dusk'}), /未登记时段/);
  const tampered = loadExample('relay.json');
  tampered.lots[0].settled.quantity = 99;
  a.throws(() => readRelay(tampered), /已交割数量不能超过批次数量/);
  const badRef = loadExample('relay.json');
  badRef.front[0].lot = 'GHOST';
  a.throws(() => readRelay(badRef), /未登记批次/);
  a.throws(() => readCostRequest({eveningWeight: 1, direction: [1, 2]}, p), /条目数/);
});

test('中站两班竞争算例：各时段余量、批次口径与最终分配（w=0）', () => {
  const p = problem();
  const plan = planRelay(p);
  a.equal(plan.schema, 'relay-plan-1');
  a.equal(plan.state, 'feasible');
  close(plan.required, 16);
  close(plan.dispatched, 16);
  a.equal(plan.shortage, 0);
  a.equal(plan.checks.settledIntegrity, true);
  a.ok(plan.checks.capacityViolation < 1e-9);
  a.ok(plan.checks.conservationResidual < 1e-8);
  a.ok(plan.checks.originSaturation < 1e-8);

  const flow = (id: string) => plan.legs.find(l => l.id === id)!.flow;
  // 前段：O-MAIN 的 10 箱走早班 F-MAIN；晚到批 L-LATE 的 6 箱走 F-LATE；晚到前段 F-ME 基准不用。
  close(flow('F-MAIN'), 10);
  close(flow('F-ME'), 0);
  close(flow('F-LATE'), 6);
  // 后段两班竞争同一批 L-MAIN：午间班 6 满容，晚班 4；次日班接 L-LATE 6。
  close(flow('K-NOON'), 6);
  close(flow('K-EVE'), 4);
  close(flow('K-NEXT'), 6);
  // 已交割车次 K-AM 不进决策网络，锁定流量恒为 4，容量余量 2 仍只作口径展示。
  const kam = plan.legs.find(l => l.id === 'K-AM')!;
  a.equal(kam.locked, true);
  a.equal(kam.segment, 'back');
  close(kam.flow, 4);
  close(kam.margin, 2);

  // 三种口径总量互不混淆：未到 6、已交割 4、当期在场可支配 10。
  a.equal(plan.totals.notArrived, 6);
  a.equal(plan.totals.settled, 4);
  a.equal(plan.totals.onHand, 10);
  close(plan.totals.evening, 4);
  close(plan.totals.noon, 6);
  close(plan.totals.next, 6);
  close(plan.totals.transportCost, 87, 1e-7);

  // 批次台账：同一批 L-MAIN 只在融合网络中出现一次供应。
  const main = plan.lots.find(l => l.id === 'L-MAIN')!;
  a.equal(main.status, 'on-hand');
  close(main.quantity, 10);
  close(main.frontInflow, 10);
  close(main.delivered, 10);
  close(main.undelivered, 0);
  approxRecord(main.byPeriod, {noon: 6, eve: 4});
  approxRecord(main.retained, {am: 10, noon: 4});
  const late = plan.lots.find(l => l.id === 'L-LATE')!;
  a.equal(late.status, 'not-arrived');
  close(late.delivered, 6);
  approxRecord(late.byPeriod, {next: 6});
  approxRecord(late.retained, {eve: 6});
  const done = plan.lots.find(l => l.id === 'L-DONE')!;
  a.equal(done.status, 'settled');
  a.ok(done.settled);
  close(done.settled!.quantity, 4);
  a.equal(done.settled!.destination, 'D-AM');

  // 逐时段余量口径。
  const acc = Object.fromEntries(plan.periods.map(x => [x.id, x]));
  close(acc.am.frontArrival, 10);
  close(acc.am.registeredArrival, 14); // L-DONE 4 + L-MAIN 10
  close(acc.am.settledTaken, 4);
  close(acc.am.plannedOut, 0);
  close(acc.am.retainedOut, 10); // L-MAIN 经等待边跨到 noon
  close(acc.noon.plannedOut, 6);
  close(acc.noon.retainedOut, 4); // 4 箱跨期留存到 eve
  close(acc.noon.backCapacity, 6);
  close(acc.noon.capacityMargin, 0);
  close(acc.eve.frontArrival, 6); // L-LATE 当日才到
  close(acc.eve.plannedOut, 4);
  close(acc.eve.retainedOut, 6); // L-LATE 按窗等待到 next
  close(acc.eve.backCapacity, 8);
  close(acc.eve.capacityMargin, 4);
  close(acc.next.plannedOut, 6);
  close(acc.next.capacityMargin, 6);

  // 去向余量同时列新计划接收与已交割接收。
  const eve = plan.destinations.find(d => d.id === 'D-EVE')!;
  close(eve.received, 4);
  close(eve.settledReceived, 0);
  a.equal(eve.target, 8);
  close(eve.residual!, 4);
  const am = plan.destinations.find(d => d.id === 'D-AM')!;
  close(am.received, 0);
  close(am.settledReceived, 4);
  close(am.residual!, 0);

  // 诊断：两段试算与融合网络全部可行，割为空。
  a.equal(plan.diagnosis.frontTrial.state, 'feasible');
  a.equal(plan.diagnosis.backTrialUntimed.state, 'feasible');
  a.equal(plan.diagnosis.coupledCut.crossing.length, 0);
  a.equal(plan.obstructions.length, 0);
});

test('晚班目标权重改变两班竞争分配，且已交割去向不被高权重挪用', () => {
  const p = problem();
  const w1 = planRelay(p, {eveningWeight: 1});
  close(w1.totals.evening, 4);
  const w3 = planRelay(p, {eveningWeight: 3});
  a.equal(w3.state, 'feasible');
  // 权重越过边际阈值后，晚班车次先填满 8，午间班只剩 2。
  close(w3.totals.evening, 8);
  close(w3.totals.noon, 2);
  close(w3.totals.next, 6);
  close(w3.legs.find(l => l.id === 'K-EVE')!.flow, 8);
  close(w3.legs.find(l => l.id === 'K-NOON')!.flow, 2);
  // 无论权重多高，K-AM 的已交割 4 箱仍锁定在 D-AM。
  for (const w of [0, 3, 100]) {
    const q = planRelay(p, {eveningWeight: w});
    close(q.legs.find(l => l.id === 'K-AM')!.flow, 4);
    a.equal(q.legs.find(l => l.id === 'K-AM')!.locked, true);
    const am = q.destinations.find(d => d.id === 'D-AM')!;
    close(am.settledReceived, 4);
    close(am.received, 0);
  }
});

test('前段成本方向的成本响应：扫描跨过耦合断点，门检只放行仍满足承接与交割的方向', () => {
  const p = problem();
  const request = readCostRequest(loadExample('relay-cost.json'), p);
  a.equal(request.eveningWeight, 1);
  // 方向向量与排序后的前段编号对齐：F-LATE=0、F-MAIN=+1（早到前段变贵）、F-ME=-1（晚到替代变便宜）。
  const low = evaluateScenario(p, 1, [0, 1, -1], 0.5, undefined, 'low');
  a.equal(low.usable, true);
  close(low.evening, 4);
  close(low.noon, 6);
  close(low.plan.legs.find(l => l.id === 'F-ME')!.flow, 4);
  const high = evaluateScenario(p, 1, [0, 1, -1], 1.2, undefined, 'high');
  a.equal(high.usable, true);
  close(high.evening, 8);
  close(high.noon, 2);
  close(high.plan.legs.find(l => l.id === 'F-ME')!.flow, 8);
  close(high.plan.legs.find(l => l.id === 'F-MAIN')!.flow, 2);

  const resp = runCostResponse(p, request);
  a.equal(resp.schema, 'relay-cost-response-1');
  // 基准支撑附近晚班量是平台，有限差分晚班导数为 0；目标导数等于当前支撑的方向货量和 10。
  a.ok(resp.finiteDifference);
  close(resp.finiteDifference!.eveningDerivative, 0, 1e-6);
  close(resp.finiteDifference!.objectiveDerivative, 10, 1e-5);
  const sweep1 = resp.points.find(x => x.label === 'sweep-1')!; // step 0.5
  close(sweep1.evening, 4);
  const sweep3 = resp.points.find(x => x.label === 'sweep-3')!; // step 1.5
  close(sweep3.evening, 8);
  a.ok(resp.eligible.includes('direction+'));
  const directionPlus = resp.points.find(x => x.label === 'direction+')!;
  close(directionPlus.evening, 8);
  a.equal(directionPlus.usable, true);

  // 前段更改把 F-LATE 容量砍到 3：融合网络只能履约 13/16，方向过门检被拦截并归因 F-LATE。
  const blockedPoint = resp.points.find(x => x.label === 'change:F-LATE')!;
  a.equal(blockedPoint.state, 'infeasible');
  a.equal(blockedPoint.usable, false);
  close(blockedPoint.shortage, 3);
  const blocked = resp.blocked.find(b => b.label === 'change:F-LATE')!;
  a.ok(blocked.blockers.some(b => b.legId === 'F-LATE' && b.kind === 'front-capacity'));
  const blocker = blocked.blockers.find(b => b.legId === 'F-LATE')!;
  close(blocker.shortage, 3);
  a.ok(/最小割|容量/.test(blocker.message));

  // 不破坏承接的前段更改仍可用（F-MAIN 减量但 F-ME 可承接）。
  const backup = evaluateScenario(p, 1, undefined, 0, [{id: 'F-MAIN', capacity: 9}], 'backup');
  a.equal(backup.state, 'feasible');
  a.equal(backup.usable, true);
});

test('两段各自配平但连接后时段中转不足：明确指出无法履约的车次与缺口', () => {
  const g = readRelay(loadExample('relay-gap.json'));
  const gp = planRelay(g);
  a.equal(gp.state, 'infeasible');
  close(gp.required, 10);
  close(gp.dispatched, 6);
  close(gp.shortage, 4);
  // 旧的分段试算视角：前段 10 箱可全部进中站，后段不计时间也有 26 容量。
  a.equal(gp.diagnosis.frontTrial.state, 'feasible');
  close(gp.diagnosis.frontTrial.moved, 10);
  a.equal(gp.diagnosis.backTrialUntimed.state, 'feasible');
  close(gp.diagnosis.backTrialUntimed.moved, 10);
  close(gp.diagnosis.backTrialUntimed.capacityTotal, 26);
  a.match(gp.diagnosis.explanation, /各自试算均可配平/);
  a.match(gp.diagnosis.explanation, /时段性中转缺口/);
  // 归因到 noon 时段 K-NOON 车次容量 6，L-GAP 时窗只允许 noon。
  const cut = gp.obstructions.find(o => o.legId === 'K-NOON' && o.lotId === null)!;
  a.ok(cut);
  close(cut.shortage, 4);
  a.match(cut.message, /K-NOON/);
  const lotIssue = gp.obstructions.find(o => o.lotId === 'L-GAP')!;
  a.ok(lotIssue);
  close(lotIssue.shortage, 4);
  a.match(lotIssue.message, /4\.0000 箱无法履约|容量均已用尽/);
  const gapLot = gp.lots.find(l => l.id === 'L-GAP')!;
  close(gapLot.delivered, 6);
  close(gapLot.undelivered, 4);
  const noon = gp.periods.find(x => x.id === 'noon')!;
  close(noon.plannedOut, 6);
  close(noon.capacityMargin, 0);
  const eve = gp.periods.find(x => x.id === 'eve')!;
  close(eve.backCapacity, 10);
  close(eve.plannedOut, 0); // 时窗关闭，eve 车次再空也不能接 L-GAP
});

test('旧分区边量试算对账：重复支配、未到货与已交割分别隔离，绝不计入当前进度', () => {
  const p = problem();
  const bundle = JSON.parse(readFileSync(fileURLToPath(exampleUrl('relay-legacy-bundle.json')), 'utf8'));
  const rec = reconcileLegacy(p, bundle);
  a.equal(rec.schema, 'relay-legacy-reconcile-1');
  a.equal(rec.trialCount, 2);
  for (const t of rec.trials) {
    a.equal(t.source, 'sealed-artifact');
    a.equal(t.digestOk, true); // 老制品摘要与重算一致
  }
  // 同一批 L-MAIN 在两个分区试算中各被当成 10 单位供应 → 重复支配 20。
  a.equal(rec.doubleCountedLots.length, 1);
  const dc = rec.doubleCountedLots[0];
  a.equal(dc.lotId, 'L-MAIN');
  a.equal(dc.appearances, 2);
  close(dc.summedTrialSupply, 20);
  a.deepEqual(dc.trialNames.sort(), ['zone-a-edge-trial', 'zone-b-edge-trial']);

  const finding = (trial: string, lot: string) =>
    rec.trials.find(t => t.name === trial)!.lots.find(l => l.lotId === lot)!;
  const mainA = finding('zone-a-edge-trial', 'L-MAIN');
  a.equal(mainA.caliber, 'on-hand');
  a.equal(mainA.includedInCurrentProgress, false);
  close(mainA.trialMass, 10);
  close(mainA.trialOutflow, 10);
  const done = finding('zone-a-edge-trial', 'L-DONE');
  a.equal(done.caliber, 'settled');
  a.equal(done.includedInCurrentProgress, false);
  close(done.trialOutflow, 4);
  a.match(done.reason, /交割/);
  const late = finding('zone-b-edge-trial', 'L-LATE');
  a.equal(late.caliber, 'not-arrived');
  a.equal(late.includedInCurrentProgress, false);
  close(late.trialOutflow, 6);
  a.match(late.reason, /未到/);
  close(rec.excluded.notArrivedOutflow, 6, 1e-6);
  close(rec.excluded.settledOutflow, 4, 1e-6);
  a.equal(rec.currentProgressNeverIncludesLegacy, true);

  // 对账只是口径隔离：对账前后新计划逐字段一致，旧流量不会注入。
  const before = planRelay(p);
  reconcileLegacy(p, bundle);
  const after = planRelay(p);
  a.deepEqual(after.totals, before.totals);
  a.deepEqual(after.legs.map(l => [l.id, l.flow]), before.legs.map(l => [l.id, l.flow]));

  // 裸原始试算与未知供应编号也能对账。
  const raw = reconcileLegacy(p, {
    trials: [{name: 'raw-one', problem: loadExample('legacy-zone-b.json'), flows: {'b-main': 10, 'b-late': 6}}],
  });
  a.equal(raw.trials[0].source, 'raw');
  const bareOld = reconcileLegacy(p, loadExample('legacy-zone-a.json'));
  a.equal(bareOld.trials.length, 1);
  a.equal(bareOld.trials[0].source, 'raw');
  a.ok(bareOld.trials[0].lots.some(l => l.lotId === 'L-MAIN' && l.caliber === 'on-hand'));
  a.ok(bareOld.trials[0].lots.some(l => l.lotId === 'L-DONE' && l.caliber === 'settled'));
  const unknown = reconcileLegacy(p, {
    name: 'ghost',
    left: [{id: 'GHOST', group: 'x', mass: 1}],
    right: [{id: 'R', group: 'y', mass: 1}],
    features: [], coefficients: [], temperature: 1,
    arcs: [{id: 'e1', from: 'GHOST', to: 'R', base: 0, feature: []}],
  });
  a.equal(unknown.trials[0].lots[0].caliber, 'unknown');
  a.equal(unknown.trials[0].lots[0].includedInCurrentProgress, false);
});

test('计划制品封存/重放：摘要一致，篡改被识别', () => {
  const p = problem();
  const seal = sealRelay(p, {eveningWeight: 1});
  const checked = replayRelay(seal);
  a.equal(checked.equal, true);
  a.equal(checked.state, 'feasible');
  const damaged = structuredClone(seal) as typeof seal;
  damaged.plan.totals.evening = 999;
  const bad = replayRelay(damaged);
  a.equal(bad.equal, false);
});

test('CLI 端到端：relay / relay-verify / relay-cost / relay-legacy / 断链摘要', async () => {
  const root = await mkdtemp(join(tmpdir(), 'relay-cli-'));
  try {
    const exe = fileURLToPath(new URL('../src/main.js', import.meta.url));
    const ex = (name: string) => fileURLToPath(exampleUrl(name));
    const run = (args: string[]) => {
      const out = spawnSync(process.execPath, [exe, ...args], {encoding: 'utf8', timeout: 30000});
      a.equal(out.status, 0, out.stderr || out.stdout);
      return JSON.parse(out.stdout) as Record<string, unknown>;
    };
    const planPath = join(root, 'plan.json');
    const summary = run(['relay', ex('relay.json'), planPath]);
    a.equal(summary.state, 'feasible');
    a.equal(summary.evening, 4);
    a.equal(summary.settled, 4);
    a.equal(summary.notArrived, 6);
    const verified = run(['relay-verify', planPath]);
    a.equal(verified.equal, true);

    const costPath = join(root, 'cost.json');
    const cost = run(['relay-cost', ex('relay.json'), ex('relay-cost.json'), costPath]);
    a.equal(cost.state, 'computed');
    a.equal(cost.blocked, 1);
    a.equal(cost.eligible, 9);

    const legacyPath = join(root, 'legacy.json');
    const legacy = run(['relay-legacy', ex('relay.json'), ex('relay-legacy-bundle.json'), legacyPath]);
    a.deepEqual(legacy.doubleCounted, ['L-MAIN']);
    a.equal(legacy.progressInjected, 0);
    const legacyDoc = JSON.parse(await readFile(legacyPath, 'utf8'));
    a.equal(legacyDoc.reconciliation.currentProgressNeverIncludesLegacy, true);
    a.equal(legacyDoc.reconciliation.excluded.notArrivedOutflow > 5.9, true);

    const gapPath = join(root, 'gap.json');
    const gap = run(['relay', ex('relay-gap.json'), gapPath]);
    a.equal(gap.state, 'infeasible');
    a.equal(gap.shortage, 4);
    a.equal((gap as {obstructions: number}).obstructions >= 1, true);
  } finally {
    await rm(root, {recursive: true, force: true});
  }
});
