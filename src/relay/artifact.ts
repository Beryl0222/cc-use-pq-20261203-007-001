
import {digest} from '../artifact/canonical.js';
import {record} from '../domain/validate.js';
import {readRelay, type RelayProblem} from './domain.js';
import {planRelay, type RelayPlan} from './engine.js';
import {readCostRequest, type CostRequest} from './domain.js';
import {runCostResponse, type CostResponse} from './engine.js';
import {reconcileLegacy, type LegacyReconciliation} from './legacy.js';

export interface RelaySeal {
  schema: 'relay-seal-1';
  kind: 'plan';
  problem: RelayProblem;
  request: {eveningWeight?: number; tolerance?: number} | null;
  plan: RelayPlan;
  digest: string;
}

export function sealRelay(problem: RelayProblem, request?: {eveningWeight?: number; tolerance?: number}) : RelaySeal {
  const plan = planRelay(problem, request);
  const body = {schema: 'relay-seal-1' as const, kind: 'plan' as const, problem, request: request ?? null, plan};
  return {...body, digest: digest(body)};
}

export function replayRelay(raw: unknown): {equal: boolean; state: string; digest: string; expected: string} {
  const data = record(raw, ['schema', 'kind', 'problem', 'request', 'plan', 'digest'], [], '多时段接驳制品');
  if (data.schema !== 'relay-seal-1' || data.kind !== 'plan') throw new Error('不是多时段接驳计划制品');
  const stamp = data.digest as string;
  const doc = data as unknown as RelaySeal;
  const {digest: _stamp, ...body} = doc;
  const expected = digest(body);
  const problem = readRelay(data.problem);
  const request = (data.request ?? null) as {eveningWeight?: number; tolerance?: number} | null;
  const checked = sealRelay(problem, request ?? undefined);
  const samePlan = digest(data.plan) === digest(checked.plan);
  return {equal: expected === stamp && samePlan && checked.digest === stamp, state: checked.plan.state,
    digest: stamp as string, expected};
}

export interface CostSeal {
  schema: 'relay-cost-seal-1';
  problemDigest: string;
  request: CostRequest;
  response: CostResponse;
  digest: string;
}

export function sealCost(problem: RelayProblem, request: CostRequest): CostSeal {
  const response = runCostResponse(problem, request);
  const body = {schema: 'relay-cost-seal-1' as const, problemDigest: digest(problem), request, response};
  return {...body, digest: digest(body)};
}

export interface LegacySeal {
  schema: 'relay-legacy-seal-1';
  problemDigest: string;
  reconciliation: LegacyReconciliation;
  digest: string;
}

export function sealLegacy(problem: RelayProblem, rawLegacy: unknown): LegacySeal {
  const reconciliation = reconcileLegacy(problem, rawLegacy);
  const body = {schema: 'relay-legacy-seal-1' as const, problemDigest: digest(problem), reconciliation};
  return {...body, digest: digest(body)};
}
