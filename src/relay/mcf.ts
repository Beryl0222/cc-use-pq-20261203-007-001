
/**
 * 连续量最小代价流： successive shortest path + SPFA。
 * 图是时间展开 DAG 及其残差；允许负代价边（晚班目标权重等价于负费用）。
 * 边的插入顺序决定等代价路径的选择，调用方按稳定编号排序后建图即可得到可复现结果。
 */

interface Arc {
  to: number;
  rev: number;
  cap: number;
  cost: number;
}

export interface EdgeRef {
  node: number;
  index: number;
}

export interface McfResult {
  dispatched: number;
  required: number;
  cost: number;
  augmentations: number;
  reachedTarget: boolean;
}

export class MinCostFlow {
  readonly graph: Arc[][] = [];
  private readonly eps: number;

  constructor(readonly size: number, totalScale = 1) {
    this.eps = Math.max(1e-11, Number.EPSILON * Math.max(1, totalScale) * 16);
    for (let i = 0; i < size; i++) this.graph.push([]);
  }

  add(from: number, to: number, capacity: number, cost: number): EdgeRef {
    const forwardIndex = this.graph[from].length;
    const backwardIndex = this.graph[to].length;
    this.graph[from].push({to, rev: backwardIndex, cap: capacity, cost});
    this.graph[to].push({to: from, rev: forwardIndex, cap: 0, cost: -cost});
    return {node: from, index: forwardIndex};
  }

  /** 正向边已发送流量 = 其反向残量。 */
  sent(ref: EdgeRef): number {
    const forward = this.graph[ref.node][ref.index];
    return this.graph[forward.to][forward.rev].cap;
  }

  /** 正向边当前残量。 */
  residual(ref: EdgeRef): number {
    return this.graph[ref.node][ref.index].cap;
  }

  reachable(source: number): boolean[] {
    const seen = new Array<boolean>(this.size).fill(false);
    const queue = [source];
    seen[source] = true;
    for (let head = 0; head < queue.length; head++) {
      const u = queue[head];
      for (const arc of this.graph[u]) {
        if (arc.cap > this.eps && !seen[arc.to]) {
          seen[arc.to] = true;
          queue.push(arc.to);
        }
      }
    }
    return seen;
  }

  private shortest(source: number, sink: number) {
    const distance = new Array<number>(this.size).fill(Number.POSITIVE_INFINITY);
    const parentNode = new Int32Array(this.size).fill(-1);
    const parentIndex = new Int32Array(this.size).fill(-1);
    const inQueue = new Uint8Array(this.size);
    const queue = [source];
    distance[source] = 0;
    inQueue[source] = 1;
    for (let head = 0; head < queue.length; head++) {
      const u = queue[head];
      inQueue[u] = 0;
      const du = distance[u];
      for (let i = 0; i < this.graph[u].length; i++) {
        const arc = this.graph[u][i];
        if (arc.cap <= this.eps) continue;
        const candidate = du + arc.cost;
        if (candidate < distance[arc.to] - 1e-12) {
          distance[arc.to] = candidate;
          parentNode[arc.to] = u;
          parentIndex[arc.to] = i;
          if (!inQueue[arc.to]) {
            inQueue[arc.to] = 1;
            queue.push(arc.to);
          }
        }
      }
    }
    return {distance, parentNode, parentIndex};
  }

  solve(source: number, sink: number, required: number): McfResult {
    let dispatched = 0;
    let cost = 0;
    let augmentations = 0;
    while (required - dispatched > this.eps) {
      const path = this.shortest(source, sink);
      if (parentMissing(path.parentNode, sink)) break;
      let amount = required - dispatched;
      let pathCost = 0;
      for (let at = sink; at !== source; at = path.parentNode[at]) {
        const u = path.parentNode[at];
        const arc = this.graph[u][path.parentIndex[at]];
        amount = Math.min(amount, arc.cap);
        pathCost += arc.cost;
      }
      if (!(amount > this.eps)) break;
      for (let at = sink; at !== source; at = path.parentNode[at]) {
        const u = path.parentNode[at];
        const arc = this.graph[u][path.parentIndex[at]];
        arc.cap -= amount;
        this.graph[arc.to][arc.rev].cap += amount;
      }
      dispatched += amount;
      cost += amount * pathCost;
      augmentations++;
    }
    return {
      dispatched,
      required,
      cost,
      augmentations,
      reachedTarget: required - dispatched <= this.eps,
    };
  }
}

function parentMissing(parent: Int32Array, sink: number): boolean {
  return parent[sink] < 0;
}
