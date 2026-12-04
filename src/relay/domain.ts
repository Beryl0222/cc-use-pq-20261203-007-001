
import {compareId, distinct, list, need, quantity, record} from '../domain/validate.js';

/**
 * 多时段接驳分配算子的领域模型。
 *
 * 时间轴由有序 period 编号组成；asOf 是当前进度截止时段：
 *  - 批次到达时段晚于 asOf 记为「未到」；
 *  - kind=settled 的批次与锁定车次是「已交割/已拿走」的历史事实，
 *    数量与去向冻结，不进入新计划的决策网络；
 *  - 其余批次在时窗内可当期转出，也可经等待边跨期留存。
 */

export interface RelayPeriod {
  id: string;
  label?: string;
}

export interface RelayZone {
  id: string;
  name?: string;
}

export interface RelayOrigin {
  id: string;
  mass: number;
}

export type DestinationRole = 'evening' | 'noon' | 'next' | 'other';

export interface RelayDestination {
  id: string;
  name?: string;
  role: DestinationRole;
  /** 分析员登记的班次目标货量（用于余量核对，不直接作为硬约束）。 */
  target?: number;
  /** 接收能力上限；缺省由接入车次容量之和约束。 */
  capacity?: number;
  /** 目标权重的问题内默认值；cost 请求中的 eveningWeight 覆盖 evening 角色。 */
  weight?: number;
}

export interface SettledCommitment {
  /** 已交割所占用的后段车次编号。 */
  back: string;
  /** 已交割去向（必须与该车次的 destination 一致）。 */
  destination: string;
  quantity: number;
}

export interface RelayLot {
  id: string;
  /** 批次到达中站的登记时段。 */
  arrival: string;
  quantity: number;
  kind: 'open' | 'settled';
  settled?: SettledCommitment;
  /** 允许转出的最早时段（含），缺省为 arrival。 */
  windowFrom?: string;
  /** 允许转出的最晚时段（含），缺省为时间轴末段。 */
  windowTo?: string;
  /** 每箱每跨一个时段的等待代价。 */
  holdCost?: number;
}

export interface FrontLeg {
  id: string;
  zone: string;
  /** 始发节点编号。 */
  from: string;
  /** 送达的中站批次。 */
  lot: string;
  /** 到达中站的时段。 */
  period: string;
  capacity: number;
  cost: number;
}

export interface BackLeg {
  id: string;
  zone: string;
  /** 去向班次/接收点。 */
  destination: string;
  /** 发车时段。 */
  period: string;
  /** 车次容量（箱）。 */
  capacity: number;
  cost: number;
}

export interface RelayProblem {
  name: string;
  periods: string[];
  asOf: string;
  zones: RelayZone[];
  origins: RelayOrigin[];
  destinations: RelayDestination[];
  lots: RelayLot[];
  front: FrontLeg[];
  back: BackLeg[];
  tolerance: number;
}

export interface FrontChange {
  id: string;
  capacity?: number;
  period?: string;
  cost?: number;
}

export interface CostDirection {
  name?: string;
  /** 与排序后的前段车次编号对齐的代价方向。 */
  direction: number[];
  step?: number;
  changes?: FrontChange[];
}

export interface CostRequest {
  eveningWeight: number;
  /** 单方向核对：相对基准的前段代价方向与步长。 */
  direction?: number[];
  step?: number;
  /** 沿 direction 的扫描点：step*k，k=0..steps（含两端）。 */
  sweep?: {steps: number; maxStep: number};
  /** 额外的前段更改候选（容量/时段/代价），逐个过门检。 */
  changes?: FrontChange[];
  /** 具名方向组，每个独立求解并过门检。 */
  directions?: CostDirection[];
  finiteDifferenceStep?: number;
  tolerance?: number;
}

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,59}$/u;

function readId(v: unknown, label: string): string {
  need(typeof v === 'string' && ID_PATTERN.test(v), label + '编号无效');
  return v;
}

function readText(v: unknown, label: string): string {
  need(typeof v === 'string' && v.trim().length >= 1 && v.length <= 80, label + '须为 1..80 字符文本');
  return v;
}

/** 可选数值字段：缺省或制品规范化后的 null 都视为未提供。 */
function optNumber(v: unknown, low: number, high: number, label: string): number | undefined {
  if (v === undefined || v === null) return undefined;
  return quantity(v, low, high, label);
}

function optText(v: unknown, label: string): string | undefined {
  if (v === undefined || v === null) return undefined;
  return readText(v, label);
}

function readPeriods(value: unknown): string[] {
  const periods = list(value, 2, 12, '时段序列', v => readId(v, '时段'));
  distinct(periods, p => p, '时段');
  return periods;
}

function periodIndex(periods: readonly string[], id: string, label: string): number {
  const i = periods.indexOf(id);
  need(i >= 0, label + '引用了未登记时段 ' + id);
  return i;
}

export function readRelay(raw: unknown): RelayProblem {
  const d = record(raw,
    ['name', 'periods', 'asOf', 'zones', 'origins', 'destinations', 'lots', 'front', 'back'],
    ['tolerance'], '多时段接驳算例');
  const name = readId(d.name, '算例');
  const periods = readPeriods(d.periods);
  const asOf = readId(d.asOf, '当前截止时段');
  periodIndex(periods, asOf, '当前截止时段');

  const zones = distinct(list(d.zones, 1, 8, '接驳区', v => {
    const z = record(v, ['id'], ['name'], '接驳区');
    return {id: readId(z.id, '接驳区'), name: optText(z.name, '接驳区名称')};
  }), z => z.id, '接驳区');
  const zoneIds = new Set(zones.map(z => z.id));

  const origins = distinct(list(d.origins, 0, 200, '始发节点', v => {
    const o = record(v, ['id', 'mass'], [], '始发节点');
    return {id: readId(o.id, '始发节点'), mass: quantity(o.mass, 0, 1e6, '始发货量')};
  }), o => o.id, '始发节点');
  const originIds = new Set(origins.map(o => o.id));

  const roles: DestinationRole[] = ['evening', 'noon', 'next', 'other'];
  const destinations = distinct(list(d.destinations, 1, 200, '班次去向', v => {
    const q = record(v, ['id', 'role'], ['name', 'target', 'capacity', 'weight'], '班次去向');
    const role = q.role;
    need(typeof role === 'string' && (roles as string[]).includes(role), '去向角色取值无效');
    return {
      id: readId(q.id, '班次去向'),
      name: optText(q.name, '去向名称'),
      role: role as DestinationRole,
      target: optNumber(q.target, 0, 1e6, '班次目标货量'),
      capacity: optNumber(q.capacity, 0, 1e6, '去向接收容量'),
      weight: optNumber(q.weight, -100, 100, '去向权重'),
    };
  }), d => d.id, '班次去向');
  const destIds = new Set(destinations.map(d => d.id));
  need(destinations.filter(d => d.role === 'evening').length <= 1, '晚班角色去向至多一个');

  const lots = distinct(list(d.lots, 1, 400, '中站批次', v => {
    const q = record(v, ['id', 'arrival', 'quantity'],
      ['kind', 'settled', 'windowFrom', 'windowTo', 'holdCost'], '中站批次');
    const arrival = readId(q.arrival, '批次到达时段');
    periodIndex(periods, arrival, '批次到达时段');
    const quantityValue = quantity(q.quantity, 0, 1e6, '批次货量');
    need(quantityValue === 0 || quantityValue >= 1e-4, '非零批次货量低于输入分辨率');
    const kind = q.kind === undefined || q.kind === null ? 'open' : q.kind;
    need(kind === 'open' || kind === 'settled', '批次状态取值无效');
    const windowFrom = q.windowFrom === undefined || q.windowFrom === null ? arrival : readId(q.windowFrom, '时窗起点');
    const windowTo = q.windowTo === undefined || q.windowTo === null ? periods[periods.length - 1] : readId(q.windowTo, '时窗终点');
    const wf = periodIndex(periods, windowFrom, '时窗起点');
    const wt = periodIndex(periods, windowTo, '时窗终点');
    const ai = periodIndex(periods, arrival, '批次到达时段');
    need(wf >= ai && wt >= wf, '批次允许时窗早于到达或顺序颠倒');
    const holdCost = optNumber(q.holdCost, -500, 500, '等待代价') ?? 0;
    let settled: SettledCommitment | undefined;
    if (kind === 'settled') {
      const s = record(q.settled, ['back', 'destination', 'quantity'], [], '已交割承诺');
      const back = readId(s.back, '已交割车次');
      const destination = readId(s.destination, '已交割去向');
      const sq = quantity(s.quantity, 1e-4, 1e6, '已交割数量');
      need(sq <= quantityValue + 1e-9, '已交割数量不能超过批次数量');
      settled = {back, destination, quantity: sq};
    } else {
      need(q.settled === undefined || q.settled === null, '未交割批次不能带交割承诺');
    }
    return {id: readId(q.id, '中站批次'), arrival, quantity: quantityValue,
      kind: kind as RelayLot['kind'], settled, windowFrom, windowTo, holdCost};
  }), l => l.id, '中站批次');
  const lotIds = new Set(lots.map(l => l.id));
  const settledBackIds = new Set(lots.filter(l => l.kind === 'settled').map(l => l.settled!.back));

  const front = distinct(list(d.front, 0, 2000, '前段车次', v => {
    const q = record(v, ['id', 'zone', 'from', 'lot', 'period', 'capacity', 'cost'], [], '前段车次');
    const zone = readId(q.zone, '接驳区');
    need(zoneIds.has(zone), '前段车次引用了未登记接驳区');
    const from = readId(q.from, '始发节点');
    need(originIds.has(from), '前段车次引用了未登记始发节点');
    const lot = readId(q.lot, '中站批次');
    need(lotIds.has(lot), '前段车次引用了未登记批次');
    const period = readId(q.period, '前段到达时段');
    periodIndex(periods, period, '前段到达时段');
    return {id: readId(q.id, '前段车次'), zone, from, lot, period,
      capacity: quantity(q.capacity, 0, 1e6, '前段车次容量'),
      cost: quantity(q.cost, -500, 500, '前段代价')};
  }), f => f.id, '前段车次');

  const back = distinct(list(d.back, 1, 2000, '后段车次', v => {
    const q = record(v, ['id', 'zone', 'destination', 'period', 'capacity', 'cost'], [], '后段车次');
    const zone = readId(q.zone, '接驳区');
    need(zoneIds.has(zone), '后段车次引用了未登记接驳区');
    const destination = readId(q.destination, '班次去向');
    need(destIds.has(destination), '后段车次引用了未登记去向');
    const period = readId(q.period, '后段发车时段');
    periodIndex(periods, period, '后段发车时段');
    return {id: readId(q.id, '后段车次'), zone, destination, period,
      capacity: quantity(q.capacity, 0, 1e6, '后段车次容量'),
      cost: quantity(q.cost, -500, 500, '后段代价')};
  }), b => b.id, '后段车次');

  // 交割承诺必须指向登记的后段车次、去向一致，且该车次容量足以容纳。
  const backById = new Map(back.map(b => [b.id, b]));
  for (const lot of lots) {
    if (lot.kind !== 'settled') continue;
    const s = lot.settled!;
    const leg = backById.get(s.back);
    need(leg !== undefined, '已交割批次引用了未登记后段车次 ' + s.back);
    need(leg.destination === s.destination, '已交割去向与车次去向不一致');
    need(s.quantity <= leg.capacity + 1e-9, '已交割数量超过锁定车次容量');
    need(periodIndex(periods, leg.period, '后段发车时段') <= periodIndex(periods, asOf, '当前截止时段'),
      '已交割车次必须发生在当前进度截止时段之前或当期');
  }
  // 被交割锁定的车次不能再作为新计划的可分配边（同一车次已执行/已占用）。
  for (const id of settledBackIds) {
    need(backById.has(id), '交割锁定车次未登记');
  }

  const tolerance = d.tolerance === undefined ? 1e-9 : quantity(d.tolerance, 1e-12, 1e-3, '残差上限');

  return {
    name, periods, asOf,
    zones: zones.sort((a, b) => compareId(a.id, b.id)),
    origins: origins.sort((a, b) => compareId(a.id, b.id)),
    destinations: destinations.sort((a, b) => compareId(a.id, b.id)),
    lots: lots.sort((a, b) => compareId(a.id, b.id)),
    front: front.sort((a, b) => compareId(a.id, b.id)),
    back: back.sort((a, b) => compareId(a.id, b.id)),
    tolerance,
  };
}

export function readCostRequest(raw: unknown, problem: RelayProblem): CostRequest {
  const d = record(raw, ['eveningWeight'],
    ['direction', 'step', 'sweep', 'changes', 'directions', 'finiteDifferenceStep', 'tolerance'],
    '成本响应请求');
  const eveningWeight = quantity(d.eveningWeight, -100, 100, '晚班目标权重');
  const frontCount = problem.front.length;
  const readDirection = (v: unknown, label: string): number[] =>
    list(v, frontCount, frontCount, label, (x, i) => quantity(x, -100, 100, label + '[' + i + ']'));
  const direction = d.direction === undefined ? undefined : readDirection(d.direction, '前段代价方向');
  const step = d.step === undefined ? 1 : quantity(d.step, 1e-7, 100, '方向步长');
  const fdStep = d.finiteDifferenceStep === undefined ? 1e-3
    : quantity(d.finiteDifferenceStep, 1e-9, 1, '有限差分幅度');
  let sweep: CostRequest['sweep'];
  if (d.sweep !== undefined) {
    const s = record(d.sweep, ['steps', 'maxStep'], [], '扫描');
    sweep = {
      steps: integerish(s.steps, 0, 200, '扫描点数'),
      maxStep: quantity(s.maxStep, 1e-7, 1000, '扫描最大步长'),
    };
  }
  const changes = d.changes === undefined ? undefined :
    distinct(list(d.changes, 1, 100, '前段更改', v => readChange(v, problem)), c => c.id + ':' + (c.period ?? '') + ':' + (c.capacity ?? '') + ':' + (c.cost ?? ''), '前段更改');
  const directions = d.directions === undefined ? undefined :
    list(d.directions, 1, 24, '具名方向', v => {
      const q = record(v, ['direction'], ['name', 'step', 'changes'], '具名方向');
      return {
        name: q.name === undefined ? undefined : readText(q.name, '方向名称'),
        direction: readDirection(q.direction, '具名方向代价'),
        step: q.step === undefined ? 1 : quantity(q.step, 1e-7, 100, '方向步长'),
        changes: q.changes === undefined ? undefined
          : list(q.changes, 1, 100, '方向更改', x => readChange(x, problem)),
      };
    });
  const tolerance = d.tolerance === undefined ? problem.tolerance : quantity(d.tolerance, 1e-12, 1e-3, '响应残差上限');
  need(frontCount > 0 || (direction === undefined && directions === undefined), '算例没有前段车次，不能给前段代价方向');
  return {eveningWeight, direction, step, sweep, changes, directions, finiteDifferenceStep: fdStep, tolerance};
}

function integerish(v: unknown, low: number, high: number, label: string): number {
  const n = quantity(v, low, high, label);
  need(Number.isSafeInteger(n), label + '须为整数');
  return n;
}

function readChange(v: unknown, problem: RelayProblem): FrontChange {
  const q = record(v, ['id'], ['capacity', 'period', 'cost'], '前段更改');
  const idValue = readId(q.id, '更改车次');
  need(problem.front.some(f => f.id === idValue), '前段更改引用了未登记车次 ' + idValue);
  if (q.period !== undefined) {
    const p = readId(q.period, '更改时段');
    need(problem.periods.includes(p), '更改时段未登记');
  }
  return {
    id: idValue,
    capacity: q.capacity === undefined ? undefined : quantity(q.capacity, 0, 1e6, '更改容量'),
    period: q.period === undefined ? undefined : String(q.period),
    cost: q.cost === undefined ? undefined : quantity(q.cost, -500, 500, '更改代价'),
  };
}

/** 把一组前段更改/代价方向应用到算例副本，返回新算例（不改原对象）。 */
export function applyFrontChanges(
  problem: RelayProblem,
  direction: number[] | undefined,
  step: number,
  changes: FrontChange[] | undefined,
): RelayProblem {
  const changeById = new Map((changes ?? []).map(c => [c.id, c]));
  const front = problem.front.map((leg, i) => {
    const d = direction?.[i] ?? 0;
    const change = changeById.get(leg.id);
    return {
      ...leg,
      cost: leg.cost + step * d + (change?.cost ?? 0),
      capacity: change?.capacity ?? leg.capacity,
      period: change?.period ?? leg.period,
    };
  });
  return {...problem, front};
}
