
import {replay} from '../artifact/run.js';
import {readProblem, type Problem as LegacyProblem} from '../domain/problem.js';
import {record} from '../domain/validate.js';
import type {RelayProblem} from './domain.js';

/**
 * 旧的分区分边量试算（schema=1 的老算子制品或等价原始试算）对账。
 *
 * 关键口径：旧试算只是历史估计，任何一条旧边流都不进入新计划的当前进度；
 * 同一午前到货批次在两个分区试算中被分别当作可支配供应时，单列重复支配；
 * 未到货批次与已交割批次的旧试算流量分别按口径剔除并说明原因。
 */

export interface LegacyLotFinding {
  lotId: string;
  matched: boolean;
  caliber: 'settled' | 'not-arrived' | 'on-hand' | 'unknown';
  trialMass: number;
  trialOutflow: number;
  includedInCurrentProgress: false;
  reason: string;
  routes: {arcId: string; to: string; flow: number}[];
}

export interface LegacyTrialReconcile {
  name: string;
  zone: string | null;
  source: 'sealed-artifact' | 'raw';
  digestOk: boolean | null;
  replayState: string | null;
  lots: LegacyLotFinding[];
}

export interface DoubleCountedLot {
  lotId: string;
  appearances: number;
  summedTrialSupply: number;
  trialNames: string[];
}

export interface LegacyReconciliation {
  schema: 'relay-legacy-reconcile-1';
  name: string;
  asOf: string;
  trialCount: number;
  trials: LegacyTrialReconcile[];
  doubleCountedLots: DoubleCountedLot[];
  excluded: {
    notArrivedOutflow: number;
    settledOutflow: number;
    unknownOutflow: number;
    duplicateSupply: number;
  };
  currentProgressNeverIncludesLegacy: true;
  note: string;
}

interface RawTrial {
  name?: string;
  zone?: string;
  problem?: unknown;
  artifact?: unknown;
  flows?: Record<string, number>;
}

function normalizeEntry(v: unknown): RawTrial {
  return record(v, [], ['name', 'zone', 'problem', 'artifact', 'flows'], '旧试算条目') as RawTrial;
}

function asTrialList(raw: unknown): RawTrial[] {
  if (Array.isArray(raw)) return raw.map(normalizeEntry);
  if (raw && typeof raw === 'object') {
    const r = raw as Record<string, unknown>;
    if (Array.isArray(r.trials)) return (r.trials as unknown[]).map(normalizeEntry);
    // 单个 schema=1 的老算子封存制品。
    if (r.schema === 1 && r.problem) {
      return [{name: typeof r.name === 'string' ? r.name : 'sealed-edge-trial', artifact: raw}];
    }
    // 单个原始老算例（含 left/arcs）。
    if (Array.isArray(r.left) && Array.isArray(r.arcs)) {
      return [{name: typeof r.name === 'string' ? r.name : 'raw-edge-trial', problem: raw}];
    }
    return [normalizeEntry(raw)];
  }
  throw new Error('旧试算 bundle 必须是对象或数组');
}

function extractLegacy(trial: RawTrial): {
  name: string; zone: string | null; source: 'sealed-artifact' | 'raw';
  digestOk: boolean | null; replayState: string | null; problem: LegacyProblem;
  flows: Map<string, number>; arcTo: Map<string, string>;
} {
  const name = typeof trial.name === 'string' ? trial.name : 'legacy-trial';
  const zone = typeof trial.zone === 'string' ? trial.zone : null;

  // 优先按已封存的老算子制品核对摘要并重算。
  const sealed = trial.artifact ?? (trial.problem === undefined && trial.flows === undefined ? trial : undefined);
  if (sealed && typeof sealed === 'object' && (sealed as {schema?: unknown}).schema === 1) {
    let digestOk: boolean | null = null;
    let replayState: string | null = null;
    try {
      const checked = replay(sealed);
      digestOk = checked.equal;
      replayState = checked.state;
    } catch {
      digestOk = false;
    }
    const doc = sealed as {problem: unknown; result?: {report?: {arcs?: {id: string; from: string; to: string; flow: number | null}[]}}};
    const problem = readProblem(doc.problem);
    const flows = new Map<string, number>();
    const arcTo = new Map<string, string>();
    for (const arc of doc.result?.report?.arcs ?? []) {
      if (typeof arc.flow === 'number') flows.set(arc.id, arc.flow);
      arcTo.set(arc.id, arc.to);
    }
    return {name, zone, source: 'sealed-artifact', digestOk, replayState, problem, flows, arcTo};
  }

  // 原始边量试算：直接给老 Problem 与可选边流（缺流时按边存在但流量未知，记 0 并保留结构）。
  const problem = readProblem(trial.problem ?? trial);
  const flows = new Map<string, number>(Object.entries(trial.flows ?? {}).map(([k, v]) => [k, Number(v)]));
  const arcTo = new Map<string, string>(problem.arcs.map(a => [a.id, a.to]));
  return {name, zone, source: 'raw', digestOk: null, replayState: null, problem, flows, arcTo};
}

function caliberOf(problem: RelayProblem, lotId: string): LegacyLotFinding['caliber'] {
  const lot = problem.lots.find(l => l.id === lotId);
  if (!lot) return 'unknown';
  if (lot.kind === 'settled') return 'settled';
  return problem.periods.indexOf(lot.arrival) > problem.periods.indexOf(problem.asOf) ? 'not-arrived' : 'on-hand';
}

function reasonFor(caliber: LegacyLotFinding['caliber'], lotId: string): string {
  switch (caliber) {
    case 'settled':
      return '批次 ' + lotId + ' 已交割，数量与去向冻结；旧试算流量不得挪用为新计划供应或进度。';
    case 'not-arrived':
      return '批次 ' + lotId + ' 在当前截止时段尚未到达；旧边量试算是未到货情形下的历史估计，不计当前进度。';
    case 'on-hand':
      return '批次 ' + lotId + ' 虽已到场，但旧分区试算只是独立边量结果；新计划以融合多时段算子的分配为准，旧流不重复计进度。';
    default:
      return '旧试算供应编号 ' + lotId + ' 在新算例批次清单中无匹配，按未知供应剔除。';
  }
}

export function reconcileLegacy(problem: RelayProblem, raw: unknown): LegacyReconciliation {
  const trials = asTrialList(raw).map(t => {
    const legacy = extractLegacy(t);
    const outflowByNode = new Map<string, {flow: number; routes: LegacyLotFinding['routes']}>();
    for (const node of legacy.problem.left) {
      outflowByNode.set(node.id, {flow: 0, routes: []});
    }
    for (const arc of legacy.problem.arcs) {
      const flow = legacy.flows.get(arc.id) ?? 0;
      const row = outflowByNode.get(arc.from) ?? {flow: 0, routes: []};
      row.flow += flow;
      row.routes.push({arcId: arc.id, to: arc.to, flow});
      outflowByNode.set(arc.from, row);
    }
    const lots: LegacyLotFinding[] = legacy.problem.left.map(node => {
      const caliber = caliberOf(problem, node.id);
      const agg = outflowByNode.get(node.id)!;
      return {
        lotId: node.id,
        matched: problem.lots.some(l => l.id === node.id),
        caliber,
        trialMass: node.mass,
        trialOutflow: agg.flow,
        includedInCurrentProgress: false,
        reason: reasonFor(caliber, node.id),
        routes: agg.routes.sort((a, b) => a.arcId < b.arcId ? -1 : a.arcId > b.arcId ? 1 : 0),
      };
    });
    return {
      name: legacy.name, zone: legacy.zone, source: legacy.source,
      digestOk: legacy.digestOk, replayState: legacy.replayState, lots,
    };
  });

  // 同一批次在多个旧分区试算中被当作可支配供应 → 重复支配。
  const appearances = new Map<string, {count: number; supply: number; names: string[]}>();
  for (const trial of trials) {
    for (const lot of trial.lots) {
      if (!lot.matched || lot.caliber === 'settled') continue;
      const cur = appearances.get(lot.lotId) ?? {count: 0, supply: 0, names: []};
      cur.count += 1;
      cur.supply += lot.trialMass;
      cur.names.push(trial.name);
      appearances.set(lot.lotId, cur);
    }
  }
  const doubleCountedLots: DoubleCountedLot[] = [...appearances.entries()]
    .filter(([, v]) => v.count > 1)
    .map(([lotId, v]) => ({lotId, appearances: v.count, summedTrialSupply: v.supply, trialNames: v.names}))
    .sort((a, b) => a.lotId < b.lotId ? -1 : 1);
  const duplicateSupply = doubleCountedLots.reduce((s, d) => s + d.summedTrialSupply - 0, 0);

  let notArrivedOutflow = 0;
  let settledOutflow = 0;
  let unknownOutflow = 0;
  for (const trial of trials) {
    for (const lot of trial.lots) {
      if (lot.caliber === 'not-arrived') notArrivedOutflow += lot.trialOutflow;
      else if (lot.caliber === 'settled') settledOutflow += lot.trialOutflow;
      else if (lot.caliber === 'unknown') unknownOutflow += lot.trialOutflow;
    }
  }

  return {
    schema: 'relay-legacy-reconcile-1',
    name: typeof (raw as {name?: unknown})?.name === 'string' ? String((raw as {name: string}).name) : problem.name + '-legacy',
    asOf: problem.asOf,
    trialCount: trials.length,
    trials,
    doubleCountedLots,
    excluded: {notArrivedOutflow, settledOutflow, unknownOutflow, duplicateSupply},
    currentProgressNeverIncludesLegacy: true,
    note: '旧分区边量试算彼此独立，同一午前到货曾被两边分别支配；本对账只做口径隔离与重复列示，' +
      '不向多时段计划注入任何旧流量。未到货、已交割与未知供应的旧试算均不计当前进度。',
  };
}
