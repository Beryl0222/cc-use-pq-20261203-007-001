
import {Residual} from '../support/flow.js';
import {sum} from '../domain/validate.js';
import {MinCostFlow, type EdgeRef} from './mcf.js';
import type {CostRequest, FrontChange, RelayProblem} from './domain.js';
import {applyFrontChanges} from './domain.js';

export type PlanState = 'feasible' | 'infeasible';

export interface LegRow {
  id: string;
  segment: 'front' | 'back';
  zone: string;
  period: string;
  periodIndex: number;
  capacity: number;
  cost: number;
  flow: number;
  margin: number;
  locked: boolean;
  executed: boolean;
  detail: string;
}

export interface LotLegFlow {
  legId: string;
  period: string;
  periodIndex: number;
  flow: number;
}

export interface LotLedger {
  id: string;
  quantity: number;
  arrival: string;
  arrivalIndex: number;
  status: 'settled' | 'not-arrived' | 'on-hand';
  windowFrom: string;
  windowTo: string;
  frontInflow: number;
  arrivalResidual: number;
  delivered: number;
  undelivered: number;
  byPeriod: Record<string, number>;
  retained: Record<string, number>;
  legs: LotLegFlow[];
  settled: {back: string; destination: string; quantity: number} | null;
}

export interface PeriodLegRow {
  id: string;
  segment: 'front' | 'back';
  capacity: number;
  flow: number;
  margin: number;
  locked: boolean;
}

export interface PeriodAccount {
  id: string;
  index: number;
  frontArrival: number;
  registeredArrival: number;
  settledTaken: number;
  plannedOut: number;
  retainedIn: number;
  retainedOut: number;
  backCapacity: number;
  backUsed: number;
  capacityMargin: number;
  legs: PeriodLegRow[];
}

export interface DestinationAccount {
  id: string;
  role: string;
  target: number | null;
  received: number;
  settledReceived: number;
  residual: number | null;
  weight: number;
}

export interface Obstruction {
  kind: 'front-capacity' | 'back-capacity' | 'window' | 'destination-capacity' | 'coupled-cut' | 'balance';
  segment: 'front' | 'back' | 'middle';
  period: string | null;
  lotId: string | null;
  legId: string | null;
  destination: string | null;
  required: number;
  available: number;
  shortage: number;
  message: string;
}

export interface TrialRow {
  id: string;
  margin: number;
  dispatched: number;
  residual: number;
}

export interface SegmentDiagnosis {
  frontTrial: {
    state: PlanState;
    required: number;
    moved: number;
    shortage: number;
    origins: TrialRow[];
    lots: TrialRow[];
    unreachable: string[];
  };
  backTrialUntimed: {
    state: PlanState;
    required: number;
    moved: number;
    shortage: number;
    capacityTotal: number;
    unreachableLots: string[];
    unreachableDestinations: string[];
  };
  coupledCut: {
    crossing: {tag: string; capacity: number; residual: number}[];
  };
  explanation: string;
}

export interface RelayPlan {
  schema: 'relay-plan-1';
  name: string;
  state: PlanState;
  asOf: string;
  asOfIndex: number;
  weight: number;
  required: number;
  dispatched: number;
  shortage: number;
  tolerance: number;
  totals: {
    frontCost: number;
    holdCost: number;
    backCost: number;
    reward: number;
    transportCost: number;
    objective: number;
    evening: number;
    noon: number;
    next: number;
    retainedCrossPeriod: number;
    notArrived: number;
    settled: number;
    onHand: number;
  };
  legs: LegRow[];
  lots: LotLedger[];
  periods: PeriodAccount[];
  destinations: DestinationAccount[];
  obstructions: Obstruction[];
  diagnosis: SegmentDiagnosis;
  checks: {
    conservationResidual: number;
    capacityViolation: number;
    settledIntegrity: boolean;
    originSaturation: number;
  };
}

interface ConnectorRef {
  lot: string;
  period: number;
  leg: string;
  ref: EdgeRef;
}

interface BuiltNetwork {
  mcf: MinCostFlow;
  S: number;
  T: number;
  q: number;
  originRefs: Map<string, EdgeRef>;
  frontRefs: Map<string, EdgeRef>;
  holdRefs: Map<string, EdgeRef>;
  connectorRefs: ConnectorRef[];
  backRefs: Map<string, EdgeRef>;
  destRefs: Map<string, EdgeRef>;
  settledBackIds: Set<string>;
  effectiveWeight: Map<string, number>;
}

const FLOW_EPS = 1e-8;

function compareId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function lotStatus(problem: RelayProblem, lot: RelayProblem['lots'][number], asOfIndex: number): LotLedger['status'] {
  if (lot.kind === 'settled') return 'settled';
  return problem.periods.indexOf(lot.arrival) > asOfIndex ? 'not-arrived' : 'on-hand';
}

function effectiveWeights(problem: RelayProblem, eveningWeight: number | undefined): Map<string, number> {
  const map = new Map<string, number>();
  for (const d of problem.destinations) {
    map.set(d.id, d.role === 'evening' ? (eveningWeight ?? d.weight ?? 0) : (d.weight ?? 0));
  }
  return map;
}

/**
 * 时间展开网络：
 * S → 始发节点 →(前段车次)→ 批次×时段库存节点 →(等待边)→ … →(时窗接入)→ 后段车次节点
 * →(车次容量边)→ 去向节点 →(权重费用边)→ T。
 * 每个批次预建全部时段库存节点；等待边只向前，故晚到流量不能倒赶更早时段的车次。
 */
function buildNetwork(problem: RelayProblem, eveningWeight: number | undefined): BuiltNetwork {
  const P = problem.periods.length;
  const settledBackIds = new Set(
    problem.lots.filter(l => l.kind === 'settled').map(l => l.settled!.back),
  );
  const openLots = problem.lots.filter(l => l.kind === 'open');
  const openBack = problem.back.filter(b => !settledBackIds.has(b.id));
  const q = sum(problem.origins.map(o => o.mass));
  const inf = Math.max(q, sum(openLots.map(l => l.quantity)), 1) + 1;

  const S = 0;
  const T = 1;
  let nextNode = 2;
  const originNodes = new Map<string, number>();
  for (const o of problem.origins) originNodes.set(o.id, nextNode++);
  const inventoryNodes = new Map<string, number>();
  for (const lot of openLots) {
    for (let t = 0; t < P; t++) inventoryNodes.set(lot.id + '#' + t, nextNode++);
  }
  const backNodes = new Map<string, number>();
  for (const b of openBack) backNodes.set(b.id, nextNode++);
  const destNodes = new Map<string, number>();
  for (const d of problem.destinations) destNodes.set(d.id, nextNode++);

  const mcf = new MinCostFlow(nextNode, q);
  const originRefs = new Map<string, EdgeRef>();
  for (const o of problem.origins) {
    originRefs.set(o.id, mcf.add(S, originNodes.get(o.id)!, o.mass, 0));
  }

  const frontRefs = new Map<string, EdgeRef>();
  for (const f of problem.front) {
    const lot = problem.lots.find(l => l.id === f.lot);
    if (!lot || lot.kind === 'settled') continue;
    const t = problem.periods.indexOf(f.period);
    frontRefs.set(f.id, mcf.add(originNodes.get(f.from)!, inventoryNodes.get(f.lot + '#' + t)!, f.capacity, f.cost));
  }

  const holdRefs = new Map<string, EdgeRef>();
  for (const lot of openLots) {
    for (let t = 0; t < P - 1; t++) {
      holdRefs.set(lot.id + '#' + t,
        mcf.add(inventoryNodes.get(lot.id + '#' + t)!, inventoryNodes.get(lot.id + '#' + (t + 1))!,
          inf, lot.holdCost ?? 0));
    }
  }

  const connectorRefs: ConnectorRef[] = [];
  for (const b of openBack) {
    const tk = problem.periods.indexOf(b.period);
    const kNode = backNodes.get(b.id)!;
    for (const lot of openLots) {
      const wf = problem.periods.indexOf(lot.windowFrom ?? lot.arrival);
      const wt = problem.periods.indexOf(lot.windowTo ?? problem.periods[P - 1]);
      if (tk < wf || tk > wt) continue;
      connectorRefs.push({
        lot: lot.id, period: tk, leg: b.id,
        ref: mcf.add(inventoryNodes.get(lot.id + '#' + tk)!, kNode, inf, 0),
      });
    }
  }

  const backRefs = new Map<string, EdgeRef>();
  for (const b of openBack) {
    backRefs.set(b.id, mcf.add(backNodes.get(b.id)!, destNodes.get(b.destination)!, b.capacity, b.cost));
  }

  const effectiveWeight = effectiveWeights(problem, eveningWeight);
  const destRefs = new Map<string, EdgeRef>();
  for (const d of problem.destinations) {
    destRefs.set(d.id, mcf.add(destNodes.get(d.id)!, T, d.capacity ?? inf, -(effectiveWeight.get(d.id) ?? 0)));
  }

  return {mcf, S, T, q, originRefs, frontRefs, holdRefs, connectorRefs, backRefs, destRefs,
    settledBackIds, effectiveWeight};
}

export function planRelay(problem: RelayProblem, request?: {eveningWeight?: number; tolerance?: number}): RelayPlan {
  const tolerance = request?.tolerance ?? problem.tolerance;
  const weight = request?.eveningWeight ??
    (problem.destinations.find(d => d.role === 'evening')?.weight ?? 0);
  const built = buildNetwork(problem, weight);
  const {mcf, S, T, q} = built;
  const solved = mcf.solve(S, T, q);

  const asOfIndex = problem.periods.indexOf(problem.asOf);
  const flowEps = Math.max(FLOW_EPS, tolerance * Math.max(1, q));

  const frontFlow = new Map<string, number>();
  for (const [id, ref] of built.frontRefs) frontFlow.set(id, mcf.sent(ref));
  const holdFlow = new Map<string, number>();
  for (const [key, ref] of built.holdRefs) holdFlow.set(key, mcf.sent(ref));
  const backFlow = new Map<string, number>();
  for (const [id, ref] of built.backRefs) backFlow.set(id, mcf.sent(ref));
  const destReceived = new Map<string, number>();
  for (const [id, ref] of built.destRefs) destReceived.set(id, mcf.sent(ref));
  const originDispatched = new Map<string, number>();
  for (const [id, ref] of built.originRefs) originDispatched.set(id, mcf.sent(ref));

  const connectorByLotLeg = new Map<string, number>();
  for (const c of built.connectorRefs) {
    const key = c.lot + '|' + c.leg;
    connectorByLotLeg.set(key, (connectorByLotLeg.get(key) ?? 0) + mcf.sent(c.ref));
  }

  const lotLedgers: LotLedger[] = problem.lots.map(lot => {
    const status = lotStatus(problem, lot, asOfIndex);
    const arrivalIndex = problem.periods.indexOf(lot.arrival);
    const frontInflow = sum(problem.front
      .filter(f => f.lot === lot.id && built.frontRefs.has(f.id))
      .map(f => frontFlow.get(f.id) ?? 0));
    const legRows: LotLegFlow[] = [];
    const byPeriod: Record<string, number> = {};
    const retained: Record<string, number> = {};
    let delivered = 0;
    for (const b of problem.back) {
      const flow = connectorByLotLeg.get(lot.id + '|' + b.id) ?? 0;
      if (flow > flowEps) {
        const pi = problem.periods.indexOf(b.period);
        legRows.push({legId: b.id, period: b.period, periodIndex: pi, flow});
        byPeriod[b.period] = (byPeriod[b.period] ?? 0) + flow;
        delivered += flow;
      }
    }
    for (const [key, value] of holdFlow) {
      if (key.startsWith(lot.id + '#') && value > flowEps) {
        const t = Number(key.split('#')[1]);
        retained[problem.periods[t]] = value;
      }
    }
    return {
      id: lot.id, quantity: lot.quantity, arrival: lot.arrival, arrivalIndex, status,
      windowFrom: lot.windowFrom ?? lot.arrival, windowTo: lot.windowTo ?? problem.periods[problem.periods.length - 1],
      frontInflow, arrivalResidual: frontInflow - lot.quantity,
      delivered,
      // 未履约口径：登记批次货量中未能接到任何后段车次的部分（含因前段割边根本未入网的货量）。
      undelivered: Math.max(0, lot.quantity - delivered),
      byPeriod, retained,
      legs: legRows.sort((a, b) => a.periodIndex - b.periodIndex || compareId(a.legId, b.legId)),
      settled: lot.kind === 'settled' ? {...lot.settled!} : null,
    };
  });

  const periodAccounts: PeriodAccount[] = problem.periods.map((pid, t) => {
    const frontArrival = sum(problem.front.filter(f => f.period === pid && built.frontRefs.has(f.id))
      .map(f => frontFlow.get(f.id) ?? 0));
    const registeredArrival = sum(problem.lots.filter(l => l.arrival === pid).map(l => l.quantity));
    const settledTaken = sum(problem.lots
      .filter(l => l.kind === 'settled' && problem.back.find(b => b.id === l.settled!.back)?.period === pid)
      .map(l => l.settled!.quantity));
    const periodBack = problem.back.filter(b => b.period === pid);
    const plannedOut = sum(periodBack.filter(b => !built.settledBackIds.has(b.id)).map(b => backFlow.get(b.id) ?? 0));
    const backCapacity = sum(periodBack.filter(b => !built.settledBackIds.has(b.id)).map(b => b.capacity));
    const retainedOutValue = sum([...holdFlow.entries()]
      .filter(([key]) => key.endsWith('#' + t)).map(([, v]) => v));
    const retainedInValue = t === 0 ? 0 : sum([...holdFlow.entries()]
      .filter(([key]) => key.endsWith('#' + (t - 1))).map(([, v]) => v));
    const legs: PeriodLegRow[] = [
      ...problem.front.filter(f => f.period === pid).map(f => ({
        id: f.id, segment: 'front' as const, capacity: f.capacity,
        flow: frontFlow.get(f.id) ?? 0, margin: f.capacity - (frontFlow.get(f.id) ?? 0),
        locked: problem.lots.find(l => l.id === f.lot)?.kind === 'settled',
      })),
      ...periodBack.map(b => {
        const locked = built.settledBackIds.has(b.id);
        const flow = locked
          ? (problem.lots.find(l => l.kind === 'settled' && l.settled!.back === b.id)?.settled!.quantity ?? 0)
          : (backFlow.get(b.id) ?? 0);
        return {id: b.id, segment: 'back' as const, capacity: b.capacity, flow,
          margin: b.capacity - flow, locked};
      }),
    ].sort((a, b) => compareId(a.id, b.id));
    return {
      id: pid, index: t, frontArrival, registeredArrival, settledTaken, plannedOut,
      retainedIn: retainedInValue, retainedOut: retainedOutValue,
      backCapacity, backUsed: plannedOut, capacityMargin: backCapacity - plannedOut, legs,
    };
  });

  const legs: LegRow[] = [
    ...problem.front.map(f => {
      const flow = frontFlow.get(f.id) ?? 0;
      const lot = problem.lots.find(l => l.id === f.lot);
      return {
        id: f.id, segment: 'front' as const, zone: f.zone, period: f.period,
        periodIndex: problem.periods.indexOf(f.period), capacity: f.capacity, cost: f.cost,
        flow, margin: f.capacity - flow, locked: lot?.kind === 'settled',
        executed: problem.periods.indexOf(f.period) <= asOfIndex,
        detail: f.from + '→' + f.lot,
      };
    }),
    ...problem.back.map(b => {
      const locked = built.settledBackIds.has(b.id);
      const settledQty = locked
        ? (problem.lots.find(l => l.kind === 'settled' && l.settled!.back === b.id)?.settled!.quantity ?? 0)
        : 0;
      const flow = locked ? settledQty : (backFlow.get(b.id) ?? 0);
      return {
        id: b.id, segment: 'back' as const, zone: b.zone, period: b.period,
        periodIndex: problem.periods.indexOf(b.period), capacity: b.capacity, cost: b.cost,
        flow, margin: b.capacity - flow, locked,
        executed: problem.periods.indexOf(b.period) <= asOfIndex,
        detail: b.id + '→' + b.destination,
      };
    }),
  ].sort((a, b) => a.segment === b.segment ? compareId(a.id, b.id) : (a.segment < b.segment ? -1 : 1));

  const destinations: DestinationAccount[] = problem.destinations.map(d => {
    const received = destReceived.get(d.id) ?? 0;
    const settledReceived = sum(problem.lots
      .filter(l => l.kind === 'settled' && l.settled!.destination === d.id)
      .map(l => l.settled!.quantity));
    return {
      id: d.id, role: d.role, target: d.target ?? null, received, settledReceived,
      residual: d.target === undefined ? null : d.target - received - settledReceived,
      weight: built.effectiveWeight.get(d.id) ?? 0,
    };
  });

  const frontCost = sum(problem.front.map(f => (frontFlow.get(f.id) ?? 0) * f.cost));
  const holdCost = sum([...holdFlow.entries()].map(([key, v]) => {
    const lotId = key.split('#')[0];
    const lot = problem.lots.find(l => l.id === lotId);
    return v * (lot?.holdCost ?? 0);
  }));
  const backCost = sum(problem.back
    .filter(b => !built.settledBackIds.has(b.id))
    .map(b => (backFlow.get(b.id) ?? 0) * b.cost));
  const reward = sum(problem.destinations.map(d => (destReceived.get(d.id) ?? 0) * (built.effectiveWeight.get(d.id) ?? 0)));
  const eveningDest = problem.destinations.find(d => d.role === 'evening');
  const evening = eveningDest ? (destReceived.get(eveningDest.id) ?? 0) : 0;
  const roleVolume = (role: string) => sum(problem.destinations.filter(d => d.role === role)
    .map(d => destReceived.get(d.id) ?? 0));
  const notArrived = sum(problem.lots.filter(l => l.kind === 'open' && problem.periods.indexOf(l.arrival) > asOfIndex).map(l => l.quantity));
  const settledTotal = sum(problem.lots.filter(l => l.kind === 'settled').map(l => l.settled!.quantity));
  const onHand = sum(problem.lots.filter(l => l.kind === 'open' && problem.periods.indexOf(l.arrival) <= asOfIndex).map(l => l.quantity));
  const retainedCrossPeriod = sum([...holdFlow.values()]);

  const state: PlanState = solved.reachedTarget ? 'feasible' : 'infeasible';
  const diagnosis = diagnose(problem, built, mcf, q, solved.dispatched, flowEps);
  const obstructions = state === 'feasible'
    ? []
    : attributeObstructions(problem, lotLedgers, legs, diagnosis, q, solved.dispatched, flowEps);

  const capacityViolation = maximumViolation(
    problem.front.map(f => [f.capacity, frontFlow.get(f.id) ?? 0] as [number, number])
      .concat(problem.back.filter(b => !built.settledBackIds.has(b.id))
        .map(b => [b.capacity, backFlow.get(b.id) ?? 0] as [number, number])));
  const conservationResidual = computeConservation(problem, built, mcf);
  const originSaturation = maximumViolation(problem.origins.map(o => [o.mass, originDispatched.get(o.id) ?? 0] as [number, number]));
  const settledIntegrity = problem.lots.filter(l => l.kind === 'settled').every(l => {
    const leg = problem.back.find(b => b.id === l.settled!.back);
    return !!leg && leg.destination === l.settled!.destination
      && l.settled!.quantity <= leg.capacity + flowEps && !built.backRefs.has(l.settled!.back);
  });

  return {
    schema: 'relay-plan-1', name: problem.name, state, asOf: problem.asOf, asOfIndex,
    weight, required: q, dispatched: solved.dispatched, shortage: Math.max(0, q - solved.dispatched),
    tolerance,
    totals: {
      frontCost, holdCost, backCost, reward,
      transportCost: frontCost + holdCost + backCost,
      objective: frontCost + holdCost + backCost - reward,
      evening, noon: roleVolume('noon'), next: roleVolume('next'),
      retainedCrossPeriod, notArrived, settled: settledTotal, onHand,
    },
    legs, lots: lotLedgers, periods: periodAccounts, destinations,
    obstructions, diagnosis,
    checks: {conservationResidual, capacityViolation, settledIntegrity, originSaturation},
  };
}

function maximumViolation(rows: [number, number][]): number {
  let worst = 0;
  for (const [cap, flow] of rows) worst = Math.max(worst, Math.max(0, flow - cap));
  return worst;
}

function computeConservation(problem: RelayProblem, built: BuiltNetwork, mcf: MinCostFlow): number {
  let worst = 0;
  const flowAt = (ref: EdgeRef | undefined) => ref ? mcf.sent(ref) : 0;
  for (const lot of problem.lots.filter(l => l.kind === 'open')) {
    for (let t = 0; t < problem.periods.length; t++) {
      let inflow = 0;
      let outflow = 0;
      for (const f of problem.front) {
        if (f.lot === lot.id && problem.periods.indexOf(f.period) === t) inflow += flowAt(built.frontRefs.get(f.id));
      }
      if (t > 0) inflow += flowAt(built.holdRefs.get(lot.id + '#' + (t - 1)));
      outflow += flowAt(built.holdRefs.get(lot.id + '#' + t));
      for (const c of built.connectorRefs) {
        if (c.lot === lot.id && c.period === t) outflow += mcf.sent(c.ref);
      }
      worst = Math.max(worst, Math.abs(inflow - outflow));
    }
  }
  return worst < 1e-7 ? 0 : worst;
}

// ---------------- 分段试算与断链归因 ----------------

function frontTrial(problem: RelayProblem, q: number): SegmentDiagnosis['frontTrial'] {
  const openLotIds = problem.lots.filter(l => l.kind === 'open').map(l => l.id);
  const lotIndex = new Map(openLotIds.map((id, i) => [id, i]));
  const nO = problem.origins.length;
  const nL = openLotIds.length;
  const S = 0;
  const T = 1 + nO + nL;
  const engine = new Residual(T + 1, 1e-9);
  const originRefs = new Map<string, ReturnType<Residual['add']>>();
  problem.origins.forEach((o, i) => originRefs.set(o.id, engine.add(S, 1 + i, o.mass)));
  const lotSinkRefs = new Map<string, ReturnType<Residual['add']>>();
  openLotIds.forEach((id, j) =>
    lotSinkRefs.set(id, engine.add(1 + nO + j, T, problem.lots.find(l => l.id === id)!.quantity)));
  for (const f of problem.front) {
    if (!lotIndex.has(f.lot)) continue;
    const oi = problem.origins.findIndex(o => o.id === f.from);
    if (oi < 0) continue;
    engine.add(1 + oi, 1 + nO + lotIndex.get(f.lot)!, f.capacity);
  }
  const moved = engine.solve(S, T, q);
  const reached = engine.reachable();
  const origins: TrialRow[] = problem.origins.map((o, i) => {
    const dispatched = engine.sent(originRefs.get(o.id)!);
    return {id: o.id, margin: o.mass, dispatched, residual: o.mass - dispatched};
  });
  const lots: TrialRow[] = openLotIds.map(id => {
    const lot = problem.lots.find(l => l.id === id)!;
    const dispatched = engine.sent(lotSinkRefs.get(id)!);
    return {id, margin: lot.quantity, dispatched, residual: lot.quantity - dispatched};
  });
  const shortage = Math.max(0, q - moved);
  // 可行流会把源边饱和，残量可达集只剩源点；不可达清单只在真的缺量时有解释意义。
  const unreachable = shortage > 1e-7
    ? problem.origins.filter((_, i) => !reached[1 + i]).map(o => o.id)
    : [];
  return {state: shortage <= 1e-7 ? 'feasible' : 'infeasible', required: q, moved, shortage,
    origins, lots, unreachable};
}

function backTrialUntimed(problem: RelayProblem, q: number): SegmentDiagnosis['backTrialUntimed'] {
  const openLots = problem.lots.filter(l => l.kind === 'open');
  const settledBackIds = new Set(problem.lots.filter(l => l.kind === 'settled').map(l => l.settled!.back));
  const openBack = problem.back.filter(b => !settledBackIds.has(b.id));
  const destIds = problem.destinations.map(d => d.id);
  const lotBase = 1;
  const legBase = lotBase + openLots.length;
  const destBase = legBase + openBack.length;
  const S = 0;
  const T = destBase + destIds.length;
  const engine = new Residual(T + 1, 1e-9);
  openLots.forEach((lot, i) => engine.add(S, lotBase + i, lot.quantity));
  openBack.forEach((b, k) => {
    const kNode = legBase + k;
    openLots.forEach((lot, i) => engine.add(lotBase + i, kNode, q + 1));
    const dj = destIds.indexOf(b.destination);
    engine.add(kNode, destBase + dj, b.capacity);
  });
  destIds.forEach((id, j) => {
    const d = problem.destinations.find(x => x.id === id)!;
    engine.add(destBase + j, T, d.capacity ?? q + 1);
  });
  const moved = engine.solve(S, T, q);
  const reached = engine.reachable();
  const shortage = Math.max(0, q - moved);
  const unreachableLots = shortage > 1e-7
    ? openLots.filter((_, i) => !reached[lotBase + i]).map(l => l.id) : [];
  const unreachableDestinations = shortage > 1e-7
    ? problem.destinations.filter((_, j) => !reached[destBase + j]).map(d => d.id) : [];
  const capacityTotal = sum(openBack.map(b => b.capacity));
  return {state: shortage <= 1e-7 ? 'feasible' : 'infeasible', required: q, moved, shortage,
    capacityTotal, unreachableLots, unreachableDestinations};
}

function diagnose(
  problem: RelayProblem, built: BuiltNetwork, mcf: MinCostFlow,
  q: number, dispatched: number, eps: number,
): SegmentDiagnosis {
  const front = frontTrial(problem, q);
  const back = backTrialUntimed(problem, q);
  const reachable = mcf.reachable(built.S);
  const crossing: SegmentDiagnosis['coupledCut']['crossing'] = [];
  const inspect = (tag: string, ref: EdgeRef) => {
    const arc = mcf.graph[ref.node][ref.index];
    // 最大流后跨可达分割的命名边即最小割资源（饱和边正向残量为 0，仍须收录）。
    if (reachable[ref.node] && !reachable[arc.to]) {
      crossing.push({tag, capacity: arc.cap + mcf.sent(ref), residual: arc.cap});
    }
  };
  for (const [id, ref] of built.frontRefs) inspect('front:' + id, ref);
  for (const [key, ref] of built.holdRefs) inspect('hold:' + key, ref);
  for (const c of built.connectorRefs) {
    inspect('connector:' + c.lot + '@' + problem.periods[c.period] + '→' + c.leg, c.ref);
  }
  for (const [id, ref] of built.backRefs) inspect('back:' + id, ref);
  for (const [id, ref] of built.destRefs) inspect('destination:' + id, ref);
  const state: PlanState = dispatched >= q - eps ? 'feasible' : 'infeasible';
  const explanation = buildExplanation(state, front, back, q, dispatched);
  return {frontTrial: front, backTrialUntimed: back, coupledCut: {crossing}, explanation};
}

function buildExplanation(state: PlanState, front: SegmentDiagnosis['frontTrial'],
  back: SegmentDiagnosis['backTrialUntimed'], q: number, dispatched: number): string {
  if (state === 'feasible') {
    return '融合时间展开网络可配平：前段到达、时窗等待与后段车次承接一次对齐，同一批次只计一次供应。';
  }
  if (front.state === 'infeasible') {
    return '前段（始发→中站）单独试算即不可配平，缺口 ' + front.shortage.toFixed(4) + '；问题在前段车次容量或批次边际。';
  }
  if (back.state === 'infeasible') {
    return '后段（中站→班次）不计时段单独试算即不可配平，缺口 ' + back.shortage.toFixed(4) + '；问题在后段车次总容量。';
  }
  return '前后两段各自试算均可配平（前段移动 ' + front.moved.toFixed(4) + '，后段不限时移动 ' +
    back.moved.toFixed(4) + '），但按到达时段与允许时窗连接后，融合网络仅能履约 ' +
    dispatched.toFixed(4) + ' / ' + q.toFixed(4) + '，存在 ' + (q - dispatched).toFixed(4) + ' 单位的时段性中转缺口。';
}

function attributeObstructions(
  problem: RelayProblem, lots: LotLedger[],
  legs: LegRow[], diagnosis: SegmentDiagnosis, q: number, dispatched: number, eps: number,
): Obstruction[] {
  const out: Obstruction[] = [];
  const gap = Math.max(0, q - dispatched);
  for (const lot of lots) {
    if (lot.status === 'settled' || lot.undelivered <= Math.max(eps, 1e-7)) continue;
    const candidates = problem.back.filter(b => {
      const pi = problem.periods.indexOf(b.period);
      const wf = problem.periods.indexOf(lot.windowFrom);
      const wt = problem.periods.indexOf(lot.windowTo);
      return pi >= wf && pi <= wt;
    });
    const saturated = candidates.filter(b => {
      const row = legs.find(l => l.id === b.id && l.segment === 'back');
      return !!row && row.margin <= Math.max(eps, 1e-7);
    });
    const periodLabel = lot.windowFrom === lot.windowTo ? lot.windowFrom : lot.windowFrom + '..' + lot.windowTo;
    if (candidates.length > 0 && saturated.length === candidates.length) {
      const legIds = saturated.map(b => b.id).join('、');
      out.push({
        kind: 'back-capacity', segment: 'back', period: lot.windowTo, lotId: lot.id,
        legId: saturated[0].id, destination: saturated[0].destination,
        required: lot.frontInflow, available: sum(saturated.map(b => legs.find(l => l.id === b.id)!.flow)),
        shortage: lot.undelivered,
        message: '批次 ' + lot.id + '（登记 ' + lot.quantity + ' 箱，' + lot.arrival + ' 到达，允许转出 ' + periodLabel +
          '）时窗内后段车次 ' + legIds + ' 容量均已用尽，' + lot.undelivered.toFixed(4) + ' 箱无法履约。',
      });
    } else {
      const cutTags = [...new Set(diagnosis.coupledCut.crossing.map(c => c.tag)
        .filter(t => t.startsWith('back:') || t.startsWith('hold:') || t.startsWith('connector:')))];
      out.push({
        kind: 'window', segment: 'middle', period: lot.windowTo, lotId: lot.id,
        legId: null, destination: null,
        required: lot.frontInflow, available: lot.delivered, shortage: lot.undelivered,
        message: '批次 ' + lot.id + ' 受到达时段与允许时窗限制，某期中转货量不足：时窗内可承接 ' +
          lot.delivered.toFixed(4) + '，缺口 ' + lot.undelivered.toFixed(4) +
          (cutTags.length ? '；约束边：' + cutTags.slice(0, 6).join('，') : '') + '。',
      });
    }
  }
  for (const c of diagnosis.coupledCut.crossing) {
    if (c.tag.startsWith('front:')) {
      const id = c.tag.slice(6);
      const f = problem.front.find(x => x.id === id);
      out.push({kind: 'front-capacity', segment: 'front', period: f?.period ?? null, lotId: f?.lot ?? null,
        legId: id, destination: null, required: q, available: dispatched, shortage: gap,
        message: '前段车次 ' + id + '（' + (f?.from ?? '') + '→' + (f?.lot ?? '') + '，时段 ' + (f?.period ?? '') +
          '，容量 ' + (f?.capacity ?? '?') + '）位于最小割上，前段接入能力约束连通货量。'});
    } else if (c.tag.startsWith('back:')) {
      const id = c.tag.slice(5);
      const b = problem.back.find(x => x.id === id);
      out.push({kind: 'back-capacity', segment: 'back', period: b?.period ?? null, lotId: null,
        legId: id, destination: b?.destination ?? null, required: q, available: dispatched, shortage: gap,
        message: '后段车次 ' + id + '（→' + (b?.destination ?? '') + '，时段 ' + (b?.period ?? '') +
          '，容量 ' + (b?.capacity ?? '?') + '）位于最小割上，承接容量不足。'});
    }
  }
  const seen = new Set<string>();
  return out.filter(o => {
    const key = o.kind + '|' + o.lotId + '|' + o.legId + '|' + o.period + '|' + o.message;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// ---------------- 成本响应与方向门检 ----------------

export interface ResponsePoint {
  label: string;
  step: number;
  state: PlanState;
  evening: number;
  noon: number;
  next: number;
  transportCost: number;
  objective: number;
  shortage: number;
  usable: boolean;
  blockers: Obstruction[];
  plan: RelayPlan;
}

export function evaluateScenario(
  problem: RelayProblem, weight: number,
  direction: number[] | undefined, step: number, changes: FrontChange[] | undefined,
  label: string,
): ResponsePoint {
  const modified = applyFrontChanges(problem, direction, step, changes);
  const plan = planRelay(modified, {eveningWeight: weight});
  const blockers = plan.state === 'feasible' ? [] : plan.obstructions;
  const usable = plan.state === 'feasible'
    && plan.checks.capacityViolation <= Math.max(1e-7, problem.tolerance * Math.max(1, plan.required))
    && plan.checks.settledIntegrity
    && plan.checks.conservationResidual <= Math.max(1e-6, problem.tolerance * 10);
  return {
    label, step, state: plan.state,
    evening: plan.totals.evening, noon: plan.totals.noon, next: plan.totals.next,
    transportCost: plan.totals.transportCost, objective: plan.totals.objective,
    shortage: plan.shortage, usable, blockers, plan,
  };
}

export interface CostResponse {
  schema: 'relay-cost-response-1';
  name: string;
  eveningWeight: number;
  base: RelayPlan;
  finiteDifference: {step: number; eveningDerivative: number; objectiveDerivative: number} | null;
  points: Array<Omit<ResponsePoint, 'plan'>>;
  eligible: string[];
  blocked: Array<{label: string; blockers: Obstruction[]}>;
}

export function runCostResponse(problem: RelayProblem, request: CostRequest): CostResponse {
  const base = planRelay(problem, {eveningWeight: request.eveningWeight, tolerance: request.tolerance});
  const points: ResponsePoint[] = [];
  let finiteDifference: CostResponse['finiteDifference'] = null;

  if (request.direction) {
    const step = request.step ?? 1;
    points.push(evaluateScenario(problem, request.eveningWeight, request.direction, 0, undefined, 'base'));
    points.push(evaluateScenario(problem, request.eveningWeight, request.direction, step, undefined, 'direction+'));
    const fd = request.finiteDifferenceStep ?? 1e-3;
    const minus = evaluateScenario(problem, request.eveningWeight, request.direction, -fd, undefined, 'fd-');
    const plus = evaluateScenario(problem, request.eveningWeight, request.direction, fd, undefined, 'fd+');
    finiteDifference = {
      step: fd,
      eveningDerivative: (plus.evening - minus.evening) / (2 * fd),
      objectiveDerivative: (plus.objective - minus.objective) / (2 * fd),
    };
    void step;
  }

  if (request.sweep) {
    const {steps, maxStep} = request.sweep;
    for (let k = 0; k <= steps; k++) {
      const s = steps === 0 ? 0 : maxStep * k / steps;
      points.push(evaluateScenario(problem, request.eveningWeight, request.direction, s, undefined, 'sweep-' + k));
    }
  }

  if (request.changes) {
    for (const change of request.changes) {
      points.push(evaluateScenario(problem, request.eveningWeight, undefined, 0, [change], 'change:' + change.id));
    }
  }

  if (request.directions) {
    for (const d of request.directions) {
      points.push(evaluateScenario(problem, request.eveningWeight, d.direction, d.step ?? 1, d.changes, d.name ?? 'direction'));
    }
  }

  const seen = new Set<string>();
  const unique = points.filter(p => {
    const key = p.label + '@' + p.step;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  return {
    schema: 'relay-cost-response-1', name: problem.name, eveningWeight: request.eveningWeight,
    base, finiteDifference,
    points: unique.map(p => ({
      label: p.label, step: p.step, state: p.state, usable: p.usable,
      evening: p.evening, noon: p.noon, next: p.next,
      transportCost: p.transportCost, objective: p.objective, shortage: p.shortage,
      blockers: p.blockers,
    })),
    eligible: unique.filter(p => p.usable).map(p => p.label),
    blocked: unique.filter(p => !p.usable).map(p => ({label: p.label, blockers: p.blockers})),
  };
}
