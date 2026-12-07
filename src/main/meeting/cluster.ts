/**
 * 说话人聚类（D-015、D-019）。纯逻辑，不依赖 electron。
 * 输入是每段话的声音特征向量（mt-diarize 输出，ERes2NetV2 192 维，D-026）。
 *
 * 判断“是不是同一个人”一律用**平均链接**：新的一段与某人每一段的余弦相似度的平均值
 * （= 归一化向量 · 该人归一化向量之和 / 段数，计算量与中心比较相同）。
 * 不用“与归一化中心的余弦”：多段平均后，各人共有的成分（同一个麦克风、外放、房间）被放大，不同的人显得很像——
 * 真人 4 人录音模拟外放后，与中心比较时不同的人升到 0.5 以上被并成一个；两两平均则同一人 ≥ 0.60、不同人 ≤ 0.53。
 * 门槛按真实会议录音标定（AliMeeting 远场 3 场 × 4 人、1～3 秒短段，D-026）：换模型后保持“把不同的人并成一个”的比例与原门槛相同。
 */

import { SPEAKER_BACKGROUND } from './background.ts'
import { AUTO_SPEAKERS } from '../../shared/types.ts'

/** 声纹模型标识：不同模型的声纹不能互相比较（会议与声纹都记下用的是哪个模型；换模型时同时重算 SPEAKER_BACKGROUND） */
export const EMBED_MODEL = 'eres2netv2-zh-cn'

export const SAME_SPEAKER = 0.57 // 平均相似度达到此值视为同一人（在线归入、句内合并；不同人误并约 0.1%）
export const KNOWN_CUT = 0.45 // 初分门槛（不同人误并约 1.4%）：先切成细分组，再按“分不分得开”合并（D-042）
export const MIN_EMBED_MS = 800 // 短于此的段声纹不可靠：不参与归类，跟随上下文
/** 声纹权重（D-053）：按有效时长加权（3 秒为 1，上限 6 秒 = 2），压低 <1.5 秒碎句对质心和组内一致度的噪声影响 */
export const WEIGHT_REF_MS = 3000
export const WEIGHT_CAP_MS = 6000
export function segmentWeight(durMs: number): number {
  const clamped = Math.min(WEIGHT_CAP_MS, Math.max(MIN_EMBED_MS, durMs))
  return clamped / WEIGHT_REF_MS
}
/** 时间连续性平滑（D-053）：只用于短句（<2.2s）且与相邻句间隔近（≤1.5s），抑制短回应在两人间乱跳，绝不覆盖清晰声纹差异 */
export const TEMPORAL_SHORT_MS = 2200
export const TEMPORAL_GAP_MS = 1500
export const TEMPORAL_BOTH_BONUS = 0.04
export const TEMPORAL_ONE_BONUS = 0.025
/** 声纹多原型（D-053）：每人最多存 5 个代表性声纹（自动兼容线下近讲 / 线上压缩等跨信道），同信道相似时融合、跨信道差异明显时另存原型 */
export const MAX_PROTOTYPES = 5
export const PROTOTYPE_MERGE_SIM = 0.75
export const PRIOR_MATCH = 0.68 // 已知声纹库保护小发言量熟人的高置信门槛（防止单人会议误拆）
export const PRIOR_OTHER_MAX = 0.48
export { AUTO_SPEAKERS }
// 两组“分得开”（D-042）：组间平均相似度 + 抽样误差（SEPARATE_SE / √较小一组的句数）< SEPARATE_RATIO × 较散一组的组内平均相似度。
// 用组内相似度做尺子而不是固定门槛：同一声源下各人的相似度一起升降（AliMeeting 远场同一人组内约 0.53，近讲约 0.68）
export const SEPARATE_RATIO = 0.8
export const SEPARATE_SE = 0.15
export const AUTO_MAX = 10 // 自动人数最多分出这么多人（与人数选项的上限一致）
export const MIN_GROUP = 3 // 至少这么多句才算一个独立的人（只说一两句的人声纹太少，分不清是人还是杂音）
// 自动人数：句数不到这一路 MINOR_SHARE 的小组，与最像的大组的平均相似度还要低于大组组内的 MINOR_RATIO 倍才算另一个人——
// 长会议里同一个人的咳嗽、笑声、离麦远的话常自成一个十几句的小组（与本人约 0.6～0.7 倍），真正说得少的人约 0.35 倍
export const MINOR_SHARE = 0.05
export const MINOR_RATIO = 0.55
// 认人（D-022、D-042）：一组的平均声纹与保存的声纹各减去背景声音后的余弦（printScore）。
// 不减背景时同一房间的不同人也很像：没到场的人约 7% 会被认成库里的同事，而本人跨会议常只有 0.68～0.75
export const PRINT_MATCH = 0.6 // AliMeeting 同场 3 句一组：误认 0.4%、漏认 0.5%；真实跨会议本人 ≥ 0.62、别人 ≤ 0.48
export const PRINT_KEEP = 0.5 // 自动认出的名字：整体归类后这一组的分数低于此值就撤掉（组里的人变了）
export const PRINT_MIN_SEGMENTS = 3 // 至少说过这么多句才认（两句一组误认明显更多）

export function normalize(v: ArrayLike<number>): Float32Array {
  let n = 0
  for (let i = 0; i < v.length; i++) n += v[i] * v[i]
  n = Math.sqrt(n) || 1
  const out = new Float32Array(v.length)
  for (let i = 0; i < v.length; i++) out[i] = v[i] / n
  return out
}

export function dot(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let s = 0
  for (let i = 0; i < a.length; i++) s += a[i] * b[i]
  return s
}

/** 余弦相似度（不要求输入已归一化） */
export function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
  return dot(a, b) / (Math.sqrt(dot(a, a) * dot(b, b)) || 1)
}

/** 一组声纹：加权归一化向量之和、段数与总权重；mean() 是未归一化的加权平均向量（与它点乘即加权平均相似度，D-053） */
class Group {
  sum: Float32Array
  n = 0
  w = 0
  w2 = 0
  constructor(dim: number) {
    this.sum = new Float32Array(dim)
  }
  add(u: ArrayLike<number>, weight = 1, count = 1): void {
    for (let i = 0; i < u.length; i++) this.sum[i] += u[i] * weight
    this.n += count
    this.w += weight
    this.w2 += weight * weight
  }
  /** 一段（已归一化）与本组的加权平均相似度 */
  avg(u: ArrayLike<number>): number {
    return this.w > 0 ? dot(u, this.sum) / this.w : -1
  }
  mean(): Float32Array {
    const denom = this.w || 1
    return Float32Array.from(this.sum, (x) => x / denom)
  }
}

/** 会议中在线归类 */
export class OnlineClusterer {
  private readonly groups = new Map<number, Group>()

  /** 加入一段到指定说话人（重建、恢复时用；可选 durMs 按时长加权，D-053） */
  seed(key: number, v: ArrayLike<number>, durMs?: number): void {
    const u = normalize(v)
    const g = this.groups.get(key) ?? new Group(u.length)
    g.add(u, durMs !== undefined ? segmentWeight(durMs) : 1)
    this.groups.set(key, g)
  }

  /** 归类：与某人平均相似度达到门槛就归入，否则调用 create 新建；已有 max 人时只归入最像的人 */
  assign(v: ArrayLike<number>, create: () => number, max = Infinity, durMs?: number): { key: number; created: boolean } {
    const u = normalize(v)
    let best = -1
    let bestSim = -Infinity
    for (const [key, g] of this.groups) {
      const s = g.avg(u)
      if (s > bestSim) {
        bestSim = s
        best = key
      }
    }
    if (best >= 0 && (bestSim >= SAME_SPEAKER || this.groups.size >= max)) {
      this.groups.get(best)!.add(u, durMs !== undefined ? segmentWeight(durMs) : 1)
      return { key: best, created: false }
    }
    const key = create()
    this.seed(key, u, durMs)
    return { key, created: true }
  }

  /** 把 from 并入 into（用户手动合并） */
  merge(from: number, into: number): void {
    const a = this.groups.get(from)
    if (!a) return
    const b = this.groups.get(into)
    if (!b) this.groups.set(into, a)
    else {
      for (let i = 0; i < b.sum.length; i++) b.sum[i] += a.sum[i]
      b.n += a.n
      b.w += a.w
      b.w2 += a.w2
    }
    this.groups.delete(from)
  }

  /** 该说话人的平均向量（未归一化，用于声纹认人与保存） */
  centroid(key: number): Float32Array | null {
    return this.groups.get(key)?.mean() ?? null
  }

  size(key: number): number {
    return this.groups.get(key)?.n ?? 0
  }

  /** 至少有 minN 段的说话人数 */
  countWith(minN: number): number {
    let n = 0
    for (const g of this.groups.values()) if (g.n >= minN) n++
    return n
  }

  /** 至少有 minN 段的说话人：与 v 的平均相似度（句内按窗口找换人位置用，D-025） */
  scores(v: ArrayLike<number>, minN: number): Array<{ key: number; sim: number }> {
    const u = normalize(v)
    const out: Array<{ key: number; sim: number }> = []
    for (const [key, g] of this.groups) if (g.n >= minN) out.push({ key, sim: g.avg(u) })
    return out
  }

  clear(): void {
    this.groups.clear()
  }
}

export interface ClusterItem {
  id: number // 段 id
  speaker: number | null // 当前所属说话人
  v: ArrayLike<number> | null // 声音特征（短段可为空）
  durMs: number
  locked: boolean // 用户手动指定过说话人：不改
  /** 可选时间线位置（毫秒，用于短句时间连续性平滑，D-053） */
  startMs?: number
  endMs?: number
}

export interface KnownPrintPrior {
  id: number
  vector?: ArrayLike<number>
  prototypes: ArrayLike<number>[]
}

export interface RegroupResult {
  /** 段 id → 说话人 */
  assign: Map<number, number>
  /** 不再出现的原说话人 → 其多数段的去向 */
  merged: Map<number, number>
  /** 最终每个说话人的平均向量（未归一化） */
  means: Map<number, Float32Array>
  /** 每个说话人参与归类的段数 */
  sizes: Map<number, number>
}

/** 一组的组内加权平均相似度（两两，不含自身）；单段没有组内相似度 */
function cohesion(g: Group): number | null {
  const denom = g.w * g.w - g.w2
  return g.n > 1 && denom > 1e-9 ? (dot(g.sum, g.sum) - g.w2) / denom : null
}

/** 两组分不开的程度（≥ 0 即分不开，D-042）：组间平均相似度 + 抽样误差 − SEPARATE_RATIO × 较散一组的组内相似度 */
function inseparability(link: number, na: number, nb: number, ca: number | null, cb: number | null): number {
  const coh = Math.min(ca ?? cb ?? SAME_SPEAKER, cb ?? ca ?? SAME_SPEAKER)
  return link + SEPARATE_SE / Math.sqrt(Math.min(na, nb)) - SEPARATE_RATIO * coh
}

/**
 * 候选组反复合并最分不开的一对（不合并约束标签不同的两组）：k 有值时合并到 k 组，否则合并到两两都分得开为止（最多 AUTO_MAX 组）。
 * 维护加权组间点积矩阵，每次合并只更新一行，长会议上百个候选组也很快。
 */
function mergeCandidates(
  groups: number[][],
  vecs: Float32Array[],
  weights: number[],
  dim: number,
  k: number | null,
  clash: (a: number[], b: number[]) => boolean
): number[][] {
  const sums = groups.map((ms) => {
    const g = new Group(dim)
    for (const i of ms) g.add(vecs[i], weights[i])
    return g
  })
  const m = groups.length
  const D = new Float64Array(m * m) // D[a·m+b] = 两组加权向量之和的点积
  for (let a = 0; a < m; a++) for (let b = a; b < m; b++) D[a * m + b] = D[b * m + a] = dot(sums[a].sum, sums[b].sum)
  const size = groups.map((ms) => ms.length)
  const weight = sums.map((g) => g.w)
  const weight2 = sums.map((g) => g.w2)
  const alive = new Array<boolean>(m).fill(true)
  const coh = (a: number) => {
    const denom = weight[a] * weight[a] - weight2[a]
    return size[a] > 1 && denom > 1e-9 ? (D[a * m + a] - weight2[a]) / denom : null
  }
  let count = m
  while (count > 1 && !(k && count <= k)) {
    let worst = -Infinity
    let pa = -1
    let pb = -1
    for (let a = 0; a < m; a++) {
      if (!alive[a]) continue
      for (let b = a + 1; b < m; b++) {
        if (!alive[b] || clash(groups[a], groups[b])) continue
        const bad = inseparability(D[a * m + b] / (weight[a] * weight[b]), size[a], size[b], coh(a), coh(b))
        if (bad > worst) {
          worst = bad
          pa = a
          pb = b
        }
      }
    }
    if (pa < 0 || (!k && worst < 0 && count <= AUTO_MAX)) break
    D[pa * m + pa] += D[pb * m + pb] + 2 * D[pa * m + pb]
    for (let c = 0; c < m; c++) if (c !== pa && alive[c]) D[pa * m + c] = D[c * m + pa] = D[pa * m + c] + D[pb * m + c]
    size[pa] += size[pb]
    weight[pa] += weight[pb]
    weight2[pa] += weight2[pb]
    groups[pa] = [...groups[pa], ...groups[pb]]
    alive[pb] = false
    count--
  }
  return groups.filter((_, a) => alive[a])
}

/** 判断某小组是否高置信命中与最像大组不同的已知声纹（D-053：保护只说了 2～3 句的熟人不被吞并） */
function protectedByKnownPrint(small: Group, big: Group, knownPrints: KnownPrintPrior[] | undefined): boolean {
  if (!knownPrints?.length || small.n < 2) return false
  const sm = small.mean()
  const bm = big.mean()
  let bestId = -1
  let bestS = -Infinity
  for (const p of knownPrints) {
    const s = voiceprintScore(sm, p.prototypes, p.vector)
    if (s > bestS) {
      bestS = s
      bestId = p.id
    }
  }
  if (bestId < 0 || bestS < PRIOR_MATCH) return false
  const hit = knownPrints.find((p) => p.id === bestId)!
  return voiceprintScore(bm, hit.prototypes, hit.vector) < PRIOR_OTHER_MAX
}

/**
 * 自动人数的复检（D-042、D-053）：返回该并掉的一组及并入的组 [from, into]，没有则 null。依次检查：
 * 少于 MIN_GROUP 句的组（高置信命中不同已知声纹且 ≥2 句的熟人例外）；占这一路不到 MINOR_SHARE、又与最像的大组不够远的小组；两两分不开的组。
 * 有约束标签（用户指定、命名过）的组不当作小组并掉。
 */
function weakestPair(
  groups: Array<{ ms: number[]; g: Group }>,
  total: number,
  tagged: (a: number) => boolean,
  clash: (a: number, b: number) => boolean,
  knownPrints?: KnownPrintPrior[]
): [number, number] | null {
  const link = (a: number, b: number) => (groups[a].g.w > 0 && groups[b].g.w > 0 ? dot(groups[a].g.sum, groups[b].g.sum) / (groups[a].g.w * groups[b].g.w) : 0)
  const nearest = (a: number) => {
    let best = -1
    let bestLink = -Infinity
    for (let b = 0; b < groups.length; b++) {
      if (b === a || clash(a, b)) continue
      const l = link(a, b)
      if (l > bestLink) {
        bestLink = l
        best = b
      }
    }
    return best
  }
  const bySize = groups.map((_, a) => a).sort((a, b) => groups[a].g.n - groups[b].g.n)
  for (const a of bySize) {
    if (tagged(a)) continue
    const near = nearest(a)
    if (near < 0) continue
    const g = groups[a].g
    const big = groups[near].g
    if (g.n < MIN_GROUP) {
      if (!protectedByKnownPrint(g, big, knownPrints)) return [a, near]
      continue
    }
    if (
      g.n < MINOR_SHARE * total &&
      g.n < big.n &&
      link(a, near) > MINOR_RATIO * (cohesion(big) ?? SAME_SPEAKER) &&
      !protectedByKnownPrint(g, big, knownPrints)
    ) {
      return [a, near]
    }
  }
  let worst = 0
  let pair: [number, number] | null = null
  for (let a = 0; a < groups.length; a++) {
    for (let b = a + 1; b < groups.length; b++) {
      if (clash(a, b)) continue
      const A = groups[a].g
      const B = groups[b].g
      const bad = inseparability(link(a, b), A.n, B.n, cohesion(A), cohesion(B))
      if (bad >= worst) {
        worst = bad
        pair = A.n <= B.n ? [a, b] : [b, a]
      }
    }
  }
  if (pair && tagged(pair[0]) && !tagged(pair[1])) pair = [pair[1], pair[0]]
  return pair
}

/**
 * 整体重新区分说话人（会议进行中定期、结束时、用户改人数时）：对所有有声纹的段做平均链接层次聚类
 * （最近邻链算法，O(n²)，4 小时会议也只需零点几秒），切成细分组后反复合并最分不开的两组——
 * 已知人数 k 时合并到 k 组，人数为 AUTO_SPEAKERS 时合并到两两都分得开并复检（D-042）；之后每段重新归到平均最像的一组（迭代 3 次）。
 * 没有人数（较早的会议）时不重新聚类，只按现有归属计算每人的平均向量。
 * 约束：锁定（用户手动指定）的段不动；用户命名过的人不会被并掉——名字跟着这个人大多数句子所在的组走，组里别人的句子照常挪走
 * （软约束）；软约束下有命名过的人分不到组（被并进了别人）时，才把命名过的人的句子全部当作约束重做（硬约束）。
 * 硬约束会把命名那一刻组里混进的别人的句子、以及之后在线归到这个名字下的句子一起锁死，越积越多：真实三人会议里会中给一个人起名后，
 * 另一人的 36 句全部并进了他，第三组只剩 4 句。
 * 结果映射回已有的说话人编号（尽量保持编号与名字不变），多出来的人用 create 新建。
 */
export function regroup(
  items: ClusterItem[],
  opts: { expected: number | null; named?: Set<number>; knownPrints?: KnownPrintPrior[]; create: () => number }
): RegroupResult {
  return regroupWith(items, opts, false) ?? regroupWith(items, opts, true)!
}

/** hardNamed = 命名过的人的句子都作为约束；软约束下有命名过的人分不到组时返回 null（此时还没有调用 create） */
function regroupWith(
  items: ClusterItem[],
  opts: { expected: number | null; named?: Set<number>; knownPrints?: KnownPrintPrior[]; create: () => number },
  hardNamed: boolean
): RegroupResult | null {
  const named = opts.named ?? new Set<number>()
  const usable = items.filter((it) => it.v && it.durMs >= MIN_EMBED_MS && it.speaker !== null)
  const n = usable.length
  const assign = new Map<number, number>()
  const merged = new Map<number, number>()
  const means = new Map<number, Float32Array>()
  const sizes = new Map<number, number>()
  if (!n) {
    for (const it of items) if (it.speaker !== null) assign.set(it.id, it.speaker)
    return { assign, merged, means, sizes }
  }
  const dim = usable[0].v!.length
  const vecs = usable.map((it) => normalize(it.v!))
  const weights = usable.map((it) => segmentWeight(it.durMs))
  // 约束标签：锁定段 → 锁定的说话人；硬约束时命名说话人的段 → 该说话人；两簇标签不同不能合并
  const tag = usable.map((it) => (it.locked || (hardNamed && named.has(it.speaker!)) ? it.speaker! : null))

  // 簇间加权相似度之和 S[a][b] = Σ_{i∈a, j∈b} w_i·w_j·(u_i·u_j)；加权平均相似度 = S / (W_a·W_b)
  const S = new Float64Array(n * n)
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) S[i * n + j] = S[j * n + i] = weights[i] * weights[j] * dot(vecs[i], vecs[j])
  const clusterW = [...weights]
  const ctag: Array<number | null> = [...tag]
  const active = new Array<boolean>(n).fill(true)
  const sim = (a: number, b: number) => (ctag[a] !== null && ctag[b] !== null && ctag[a] !== ctag[b] ? -Infinity : S[a * n + b] / (clusterW[a] * clusterW[b]))

  // 最近邻链：得到整棵合并树（加权平均链接同样满足可约性，按相似度从高到低应用即为贪心结果）
  const merges: Array<{ a: number; b: number; s: number }> = []
  let remaining = n
  const chain: number[] = []
  while (remaining > 1) {
    if (!chain.length) chain.push(active.indexOf(true))
    const a = chain[chain.length - 1]
    const prev = chain.length > 1 ? chain[chain.length - 2] : -1
    let b = -1
    let best = -Infinity
    for (let c = 0; c < n; c++) {
      if (!active[c] || c === a) continue
      const s = sim(a, c)
      if (s > best || (s === best && c === prev)) {
        best = s
        b = c
      }
    }
    if (b < 0 || best === -Infinity) {
      // 与其余所有簇都有约束冲突：自成一簇，退出合并
      active[a] = false
      chain.pop()
      remaining--
      continue
    }
    if (b !== prev) {
      chain.push(b)
      continue
    }
    chain.pop()
    chain.pop()
    merges.push({ a, b, s: best })
    for (let c = 0; c < n; c++) {
      if (c === a || c === b) continue
      S[a * n + c] = S[c * n + a] = S[a * n + c] + S[b * n + c]
    }
    clusterW[a] += clusterW[b]
    ctag[a] = ctag[a] ?? ctag[b]
    active[b] = false
    remaining--
  }

  // 切树：按相似度从高到低应用合并
  merges.sort((x, y) => y.s - x.s)
  const auto = opts.expected === AUTO_SPEAKERS
  const k = opts.expected && opts.expected > 0 ? opts.expected : null
  const cutAt = (cut: number, maxMerges = Infinity): number[][] => {
    const root = Array.from({ length: n }, (_, i) => i)
    const find = (x: number): number => (root[x] === x ? x : (root[x] = find(root[x])))
    let done = 0
    for (const m of merges) {
      if (m.s < cut || done >= maxMerges) break
      const ra = find(m.a)
      const rb = find(m.b)
      if (ra === rb) continue
      root[rb] = ra
      done++
    }
    const members = new Map<number, number[]>()
    for (let i = 0; i < n; i++) {
      const r = find(i)
      const list = members.get(r)
      if (list) list.push(i)
      else members.set(r, [i])
    }
    return [...members.values()]
  }
  const durOf = (ms: number[]) => ms.reduce((t, i) => t + usable[i].durMs, 0)
  const sumOf = (ms: number[]) => {
    const g = new Group(dim)
    for (const i of ms) g.add(vecs[i], weights[i])
    return g
  }
  const tagOf = (ms: number[]) => ms.map((i) => tag[i]).find((t) => t !== null) ?? null
  const clash = (a: number[], b: number[]) => {
    const ta = tagOf(a)
    const tb = tagOf(b)
    return ta !== null && tb !== null && ta !== tb
  }
  let clusterList: number[][]
  if (k || auto) {
    // 先按 KNOWN_CUT 切成细分组；有约束标签、至少 MIN_GROUP 句、或高置信命中已知声纹（≥2 句）的组作为候选
    let fine = cutAt(KNOWN_CUT)
    if (k && fine.length < k) fine = cutAt(-Infinity, n - k)
    fine.sort((x, y) => durOf(y) - durOf(x))
    const keepPrior = (ms: number[]) => {
      if (!opts.knownPrints?.length || ms.length < 2) return false
      const g = sumOf(ms)
      return opts.knownPrints.some((p) => voiceprintScore(g.mean(), p.prototypes, p.vector) >= PRIOR_MATCH)
    }
    let cand = fine.filter((ms) => ms.length >= MIN_GROUP || tagOf(ms) !== null || (auto && keepPrior(ms)))
    if (k && cand.length < k) cand = [...new Set([...cand, ...fine.slice(0, k)])]
    if (!cand.length) cand = fine.slice(0, 1)
    // 同一个约束标签（同一个命名过的人）的各组先并成一组：标签就是“这些是同一个人”
    const byTag = new Map<number, number[]>()
    const free: number[][] = []
    for (const ms of cand) {
      const t = tagOf(ms)
      if (t === null) free.push(ms)
      else byTag.set(t, [...(byTag.get(t) ?? []), ...ms])
    }
    cand = [...byTag.values(), ...free]
    let majors = mergeCandidates(cand.map((ms) => [...ms]), vecs, weights, dim, k, clash)
    const fixed = new Set<number>() // 有约束标签的段不挪动
    for (const ms of majors) for (const i of ms) if (tag[i] !== null) fixed.add(i)
    // 时间序下标：仅当所有 usable 段都有 startMs / endMs 时启用短句时间连续性平滑（D-053）
    const hasTimes = usable.every((it) => it.startMs !== undefined && it.endMs !== undefined)
    const timeOrder = hasTimes ? usable.map((_, i) => i).sort((a, b) => usable[a].startMs! - usable[b].startMs!) : []
    const timePos = new Int32Array(n).fill(-1)
    timeOrder.forEach((idx, pos) => (timePos[idx] = pos))
    // 每段重新归到加权平均最像的主组（迭代 3 次）
    const reassign = (majors: number[][]): number[] => {
      const m = majors.length
      let owner = new Array<number>(n).fill(-1)
      majors.forEach((ms, j) => ms.forEach((i) => (owner[i] = j)))
      for (let iter = 0; iter < 3; iter++) {
        const sums = majors.map((_, j) => sumOf(owner.map((o, i) => (o === j ? i : -1)).filter((i) => i >= 0)))
        const next = [...owner]
        for (let i = 0; i < n; i++) {
          if (fixed.has(i)) continue
          let best = owner[i]
          let bestSim = -Infinity
          for (let j = 0; j < m; j++) {
            const g = sums[j]
            const self = owner[i] === j
            const denom = g.w - (self ? weights[i] : 0)
            if (denom <= 1e-9) continue
            const t = tagOf(majors[j])
            if (tag[i] !== null && t !== null && t !== tag[i]) continue
            const s = (dot(vecs[i], g.sum) - (self ? weights[i] : 0)) / denom
            if (s > bestSim) {
              bestSim = s
              best = j
            }
          }
          next[i] = best
        }
        // 不能把某个人的段全部拉走（选了几个人就保证分出几个人）：留下与自己这组最像、相对最像别组差得最多的一段
        for (let j = 0; j < m; j++) {
          if (next.includes(j)) continue
          let keep = -1
          let margin = -Infinity
          for (let i = 0; i < n; i++) {
            if (owner[i] !== j || fixed.has(i) || next[i] < 0) continue
            const g = sums[j]
            const ownDenom = g.w - weights[i]
            const own = ownDenom > 1e-9 ? (dot(vecs[i], g.sum) - weights[i]) / ownDenom : 1
            const to = sums[next[i]]
            const other = to.w > 0 ? dot(vecs[i], to.sum) / to.w : 0
            if (own - other > margin) {
              margin = own - other
              keep = i
            }
          }
          if (keep >= 0) next[keep] = j
        }
        owner = next
      }
      return owner
    }
    // 收敛后对短句做单轮同步时间连续性平滑（不重跑长句重归属，也不破坏各组最小句数不变量）
    const smoothTemporal = (owner: number[], majors: number[][]): number[] => {
      const m = majors.length
      const sums = majors.map((_, j) => sumOf(owner.map((o, i) => (o === j ? i : -1)).filter((i) => i >= 0)))
      const counts = sums.map((g) => g.n)
      const minKeep = counts.map((c, j) => (auto && tagOf(majors[j]) === null ? Math.min(c, MIN_GROUP) : 1))
      const left = [...counts]
      const next = [...owner]
      for (let i = 0; i < n; i++) {
        const cur = owner[i]
        if (cur < 0 || fixed.has(i) || usable[i].durMs >= TEMPORAL_SHORT_MS) continue
        if (left[cur] <= minKeep[cur]) continue
        const pos = timePos[i]
        let prevOwner = -1
        let nextOwner = -1
        if (pos > 0) {
          const p = timeOrder[pos - 1]
          if (usable[i].startMs! - usable[p].endMs! <= TEMPORAL_GAP_MS) prevOwner = owner[p]
        }
        if (pos >= 0 && pos + 1 < timeOrder.length) {
          const q = timeOrder[pos + 1]
          if (usable[q].startMs! - usable[i].endMs! <= TEMPORAL_GAP_MS) nextOwner = owner[q]
        }
        if (prevOwner < 0 && nextOwner < 0) continue
        let best = cur
        let bestSim = -Infinity
        for (let j = 0; j < m; j++) {
          const g = sums[j]
          const self = cur === j
          const denom = g.w - (self ? weights[i] : 0)
          if (denom <= 1e-9) continue
          const t = tagOf(majors[j])
          if (tag[i] !== null && t !== null && t !== tag[i]) continue
          let s = (dot(vecs[i], g.sum) - (self ? weights[i] : 0)) / denom
          if (prevOwner === j && nextOwner === j) s += TEMPORAL_BOTH_BONUS
          else if (prevOwner === j || nextOwner === j) s += TEMPORAL_ONE_BONUS
          if (s > bestSim) {
            bestSim = s
            best = j
          }
        }
        if (best !== cur) {
          left[cur]--
          left[best]++
          next[i] = best
        }
      }
      return next
    }
    let owner = reassign(majors)
    // 自动人数：重新归属后再检验一遍——太小、像同一人杂音的小组、与别组分不开的组并掉后重做（最多 8 轮）
    for (let round = 0; auto && round < 8 && majors.length > 1; round++) {
      const groups = majors.map((ms, j) => ({ ms, g: sumOf(owner.map((o, i) => (o === j ? i : -1)).filter((i) => i >= 0)) }))
      const pair = weakestPair(groups, n, (a) => tagOf(majors[a]) !== null, (a, b) => clash(majors[a], majors[b]), opts.knownPrints)
      if (!pair) break
      const [from, into] = pair
      majors = majors.map((ms, j) => (j === into ? [...ms, ...majors[from]] : ms)).filter((_, j) => j !== from)
      owner = reassign(majors)
    }
    if (hasTimes && majors.length > 1) {
      majors = majors.map((_, j) => owner.map((o, i) => (o === j ? i : -1)).filter((i) => i >= 0)).filter((ms) => ms.length)
      if (majors.length > 1) owner = smoothTemporal(owner, majors)
    }
    clusterList = majors.map((_, j) => owner.map((o, i) => (o === j ? i : -1)).filter((i) => i >= 0)).filter((ms) => ms.length)
  } else {
    // 没有人数：保持现有归属
    const bySpeaker = new Map<number, number[]>()
    usable.forEach((it, i) => bySpeaker.set(it.speaker!, [...(bySpeaker.get(it.speaker!) ?? []), i]))
    clusterList = [...bySpeaker.values()]
  }
  clusterList.sort((x, y) => y.length - x.length)

  // 每个簇映射到已有说话人：锁定/命名标签优先，否则取簇内最多的原说话人（每个说话人只用一次）
  const speakerOf = new Map<number[], number>()
  const used = new Set<number>()
  for (const ms of clusterList) {
    const t = ms.map((i) => tag[i]).find((x) => x !== null)
    if (t !== undefined && t !== null && !used.has(t)) {
      speakerOf.set(ms, t)
      used.add(t)
    }
  }
  if (!hardNamed && named.size) {
    // 软约束：命名过的人按句数从多到少各认领一组（名字跟着自己大多数句子走），只认领自己句子最多的组（不把名字安到别人的组上）；
    // 有人一组也认领不到（被并进了别人）就改用硬约束重做
    const pairs: Array<{ ms: number[]; sp: number; c: number }> = []
    for (const ms of clusterList) {
      if (speakerOf.has(ms)) continue
      const votes = new Map<number, number>()
      for (const i of ms) votes.set(usable[i].speaker!, (votes.get(usable[i].speaker!) ?? 0) + 1)
      const top = Math.max(...votes.values())
      for (const [sp, c] of votes) if (named.has(sp) && c === top) pairs.push({ ms, sp, c })
    }
    pairs.sort((x, y) => y.c - x.c)
    for (const { ms, sp } of pairs) {
      if (speakerOf.has(ms) || used.has(sp)) continue
      speakerOf.set(ms, sp)
      used.add(sp)
    }
    if (usable.some((it) => named.has(it.speaker!) && !used.has(it.speaker!))) return null
  }
  for (const ms of clusterList) {
    if (speakerOf.has(ms)) continue
    const votes = new Map<number, number>()
    for (const i of ms) votes.set(usable[i].speaker!, (votes.get(usable[i].speaker!) ?? 0) + 1)
    const pick = [...votes].sort((x, y) => y[1] - x[1]).find(([sp]) => !used.has(sp))?.[0]
    const sp = pick ?? opts.create()
    speakerOf.set(ms, sp)
    used.add(sp)
  }

  const oldVotes = new Map<number, Map<number, number>>() // 原说话人 → 新说话人的票数（给没有声纹的短段用）
  for (const [ms, sp] of speakerOf) {
    const g = new Group(dim)
    for (const i of ms) {
      g.add(vecs[i], weights[i])
      assign.set(usable[i].id, sp)
      const old = usable[i].speaker!
      const m = oldVotes.get(old) ?? new Map<number, number>()
      m.set(sp, (m.get(sp) ?? 0) + 1)
      oldVotes.set(old, m)
    }
    means.set(sp, g.mean())
    sizes.set(sp, g.n)
  }
  const fate = new Map<number, number>()
  for (const [old, m] of oldVotes) fate.set(old, [...m].sort((x, y) => y[1] - x[1])[0][0])
  for (const [old, to] of fate) if (old !== to && !used.has(old)) merged.set(old, to)
  const datedUsable = usable.filter((it) => it.startMs !== undefined && it.endMs !== undefined)
  for (const it of items) {
    if (assign.has(it.id) || it.speaker === null) continue
    if (it.locked) {
      assign.set(it.id, it.speaker)
      continue
    }
    // 没有声纹的短段：有时间戳时优先跟紧邻（≤1.5s）的已归类句子，否则按原说话人去向
    let neighborSp: number | undefined
    if (it.startMs !== undefined && it.endMs !== undefined && datedUsable.length) {
      let bestGap = TEMPORAL_GAP_MS + 1
      for (const u of datedUsable) {
        const gap = Math.max(0, Math.max(it.startMs - u.endMs!, u.startMs! - it.endMs))
        if (gap < bestGap) {
          bestGap = gap
          neighborSp = assign.get(u.id)
        }
      }
    }
    assign.set(it.id, neighborSp ?? fate.get(it.speaker) ?? it.speaker)
  }
  return { assign, merged, means, sizes }
}

/**
 * 一组与声纹的匹配分（D-042）：两边的平均声纹各减去背景声音（SPEAKER_BACKGROUND）后的余弦。
 * 同一人跨会议约 0.62～1，同一房间的别人 ≤ 0.5；不减背景时两者都在 0.5～0.9，同一房间里容易认错人。
 */
export function printScore(mean: ArrayLike<number>, print: ArrayLike<number>): number {
  const bg = mean.length === SPEAKER_BACKGROUND.length ? SPEAKER_BACKGROUND : null
  let ab = 0
  let aa = 0
  let bb = 0
  for (let i = 0; i < mean.length; i++) {
    const x = mean[i] - (bg ? bg[i] : 0)
    const y = print[i] - (bg ? bg[i] : 0)
    ab += x * y
    aa += x * x
    bb += y * y
  }
  return aa > 0 && bb > 0 ? ab / Math.sqrt(aa * bb) : -1
}

/** 多原型声纹匹配分（D-053）：取与该人所有已保存原型及全局主均值的最高分，兼顾线下近讲 / 线上压缩等跨信道 */
export function voiceprintScore(mean: ArrayLike<number>, prototypes: ArrayLike<number>[], primaryVector?: ArrayLike<number>): number {
  let best = primaryVector && primaryVector.length === mean.length ? printScore(mean, primaryVector) : -1
  for (const p of prototypes) {
    if (p.length !== mean.length) continue
    const s = printScore(mean, p)
    if (s > best) best = s
  }
  return best
}

/**
 * 按声纹库给本场的说话人认名字（D-022、D-042、D-053）：每组（平均向量 + 段数，至少 PRINT_MIN_SEGMENTS 句）与每个声纹（多原型）打分，
 * 达到 PRINT_MATCH 的配对按分数从高到低一一指派（一个声纹只给一个人；taken 是本场已用过的声纹）。返回 说话人 → 声纹 id。
 */
export function identifySpeakers(
  groups: Array<{ key: number; mean: ArrayLike<number>; n: number }>,
  prints: Array<{ id: number; vector: ArrayLike<number>; prototypes?: ArrayLike<number>[] }>,
  taken: Set<number> = new Set()
): Map<number, number> {
  const cand: Array<{ key: number; id: number; s: number }> = []
  for (const g of groups) {
    if (g.n < PRINT_MIN_SEGMENTS) continue
    for (const p of prints) {
      if (taken.has(p.id)) continue
      const protos = (p.prototypes?.length ? p.prototypes : [p.vector]).filter((v) => v.length === g.mean.length)
      if (!protos.length && p.vector.length !== g.mean.length) continue
      const s = voiceprintScore(g.mean, protos, p.vector)
      if (s >= PRINT_MATCH) cand.push({ key: g.key, id: p.id, s })
    }
  }
  cand.sort((x, y) => y.s - x.s)
  const out = new Map<number, number>()
  const used = new Set(taken)
  for (const c of cand) {
    if (out.has(c.key) || used.has(c.id)) continue
    out.set(c.key, c.id)
    used.add(c.id)
  }
  return out
}

/** 声纹更新：两个平均向量按段数加权平均（保持未归一化） */
export function blendVoiceprint(old: ArrayLike<number>, oldN: number, add: ArrayLike<number>, addN: number): Float32Array {
  const out = new Float32Array(old.length)
  const total = oldN + addN || 1
  for (let i = 0; i < old.length; i++) out[i] = (old[i] * oldN + add[i] * addN) / total
  return out
}

/**
 * 会议内给说话人改名并记住声音时，决定应更新哪条已有声纹记录（D-053）：
 * 仅当未改换名字时才复用原 voiceprint_id；纠正自动误认名字或改成另一个人的名字时只按新名字匹配，绝不篡改原声纹主人的记录。
 */
export function resolveVoiceprintTarget<T extends { id: number; name: string }>(
  speaker: { name: string | null; voiceprint_id: number | null; auto_named: number | boolean },
  cleanName: string,
  prints: T[]
): T | null {
  if (speaker.voiceprint_id !== null && speaker.name === cleanName) {
    const byId = prints.find((p) => p.id === speaker.voiceprint_id && p.name === cleanName)
    if (byId) return byId
  }
  return prints.find((p) => p.name === cleanName) ?? null
}

/**
 * 纯净声纹提取（D-053）：从说话人的逐句声纹中剔除离群脏句（混进来的别人、笑声、重噪声），再按有效时长加权平均。
 * 判离群先用等权留一法平均相似度（防止混入的 1 句异人长句凭高时长权重绑架初始均值），至少 4 句时丢弃最低 25% 及显著离群段。
 */
export function extractVoiceprint(items: Array<{ v: ArrayLike<number>; durMs: number }>): Float32Array | null {
  const valid = items.filter((it) => it.durMs >= MIN_EMBED_MS && it.v.length > 0)
  if (!valid.length) return null
  const dim = valid[0].v.length
  const normed = valid.map((it) => ({ u: normalize(it.v), w: segmentWeight(it.durMs) }))
  if (normed.length < 4) {
    const init = new Group(dim)
    for (const x of normed) init.add(x.u, x.w)
    return init.mean()
  }
  const sumU = new Float32Array(dim)
  for (const x of normed) for (let d = 0; d < dim; d++) sumU[d] += x.u[d]
  const denom = normed.length - 1
  const scored = normed.map((x) => ({ ...x, sim: (dot(x.u, sumU) - 1) / denom })).sort((a, b) => b.sim - a.sim)
  const keepCount = Math.max(2, Math.ceil(scored.length * 0.75))
  const topMean = (scored[0].sim + scored[1].sim) / 2
  const floor = Math.min(0.35, topMean * 0.6)
  const kept = scored.slice(0, keepCount).filter((x, idx) => idx < 2 || x.sim >= floor)
  const clean = new Group(dim)
  for (const x of kept) clean.add(x.u, x.w)
  return clean.mean()
}

/**
 * 合并多原型声纹（D-053）：新原型与已有某个原型同信道相似（≥ PROTOTYPE_MERGE_SIM）则融合更新该原型；
 * 否则在样本数足够（≥ PRINT_MIN_SEGMENTS）时作为跨信道新原型追加（最多 MAX_PROTOTYPES 个，满员时合并最接近的一对），
 * 拦截高方差单句短样本进入独立原型槽位。
 */
export function mergePrototypes(
  existing: Float32Array[],
  next: Float32Array,
  max = MAX_PROTOTYPES,
  addCount = PRINT_MIN_SEGMENTS
): Float32Array[] {
  const protos: Float32Array[] = existing.map((v) => Float32Array.from(v))
  const add: Float32Array = Float32Array.from(next)
  if (!protos.length) return [add]
  let bestIdx = -1
  let bestSim = -Infinity
  for (let i = 0; i < protos.length; i++) {
    const s = printScore(protos[i], add)
    if (s > bestSim) {
      bestSim = s
      bestIdx = i
    }
  }
  if (bestIdx >= 0 && bestSim >= PROTOTYPE_MERGE_SIM) {
    protos[bestIdx] = blendVoiceprint(protos[bestIdx], 2, add, 1)
    return protos
  }
  if (addCount < PRINT_MIN_SEGMENTS) {
    if (bestIdx >= 0 && bestSim >= PRINT_MATCH) protos[bestIdx] = blendVoiceprint(protos[bestIdx], 4, add, 1)
    return protos
  }
  protos.push(add)
  while (protos.length > max) {
    let pa = 0
    let pb = 1
    let hi = -Infinity
    for (let a = 0; a < protos.length; a++) {
      for (let b = a + 1; b < protos.length; b++) {
        const s = printScore(protos[a], protos[b])
        if (s > hi) {
          hi = s
          pa = a
          pb = b
        }
      }
    }
    protos[pa] = blendVoiceprint(protos[pa], 1, protos[pb], 1)
    protos.splice(pb, 1)
  }
  return protos
}

/** 序列化 / 反序列化多原型声纹（连续 Float32Array 拼接，兼容老库 NULL → 回退单向量） */
export function encodePrototypes(protos: Float32Array[]): Buffer {
  if (!protos.length) return Buffer.alloc(0)
  const dim = protos[0].length
  const out = Buffer.alloc(protos.length * dim * 4)
  for (let i = 0; i < protos.length; i++) {
    Buffer.from(protos[i].buffer, protos[i].byteOffset, dim * 4).copy(out, i * dim * 4)
  }
  return out
}

export function decodePrototypes(buf: Buffer | null | undefined, dim: number): Float32Array[] {
  if (!buf || dim <= 0) return []
  const stride = dim * 4
  const count = Math.floor(buf.byteLength / stride)
  const out: Float32Array[] = []
  for (let i = 0; i < count; i++) {
    const copy = new Uint8Array(buf.subarray(i * stride, (i + 1) * stride))
    out.push(new Float32Array(copy.buffer, 0, dim))
  }
  return out
}

export const RESPLIT_MIN_MS = 3500
export const RESPLIT_MAX_SIM = 0.55
export const RESPLIT_MAX_MARGIN = 0.08
export const RESPLIT_LOW_SIM_MARGIN = 0.18
export const RESPLIT_MIN_RUNNER_UP = 0.25

/**
 * 会后/导入全局精分（D-053）：找出疑似混入多人的长段（≥ 3.5 秒、未手动锁定、次优说话人有足够竞争力且与当前归属接近），
 * 排除远场单人正常低分长句（次优说话人很远），按可疑程度从高到低返回最多 limit 个段 id。
 */
export function findSuspiciousMixed(
  items: Array<{ id: number; speaker: number | null; v: ArrayLike<number> | null; durMs: number; locked?: boolean }>,
  means: Map<number, Float32Array>,
  limit = 20
): number[] {
  if (means.size < 2) return []
  const cands: Array<{ id: number; badness: number }> = []
  for (const it of items) {
    if (it.locked || !it.v || it.speaker === null || it.durMs < RESPLIT_MIN_MS) continue
    const ownMean = means.get(it.speaker)
    if (!ownMean) continue
    const u = normalize(it.v)
    const own = dot(u, ownMean)
    let runnerUp = -Infinity
    for (const [sp, m] of means) {
      if (sp === it.speaker) continue
      const s = dot(u, m)
      if (s > runnerUp) runnerUp = s
    }
    const margin = own - runnerUp
    const closeRace = margin < RESPLIT_MAX_MARGIN && runnerUp >= RESPLIT_MIN_RUNNER_UP
    const weakAndContested = own < RESPLIT_MAX_SIM && margin < RESPLIT_LOW_SIM_MARGIN && runnerUp >= RESPLIT_MIN_RUNNER_UP
    if (closeRace || weakAndContested) {
      cands.push({ id: it.id, badness: Math.max(RESPLIT_MAX_MARGIN - margin, RESPLIT_MAX_SIM - own - margin) })
    }
  }
  cands.sort((a, b) => b.badness - a.badness)
  return cands.slice(0, limit).map((c) => c.id)
}

export interface AssignedPart {
  speakerId: number | null
  startSample: number
  endSample: number
  embedding: Float32Array | null
}

/** 会后重切（D-053）：合并相邻且归属同一说话人的子段；若全部子段归属同一人则只剩 1 段，调用方跳过重转写 */
export function mergeAssignedParts(parts: AssignedPart[], sampleRate = 16000): AssignedPart[] {
  const out: Array<{ speakerId: number | null; startSample: number; endSample: number; g: Group | null }> = []
  for (const p of parts) {
    const last = out.at(-1)
    const u = p.embedding ? normalize(p.embedding) : null
    const w = segmentWeight(Math.round(((p.endSample - p.startSample) / sampleRate) * 1000))
    if (last && last.speakerId === p.speakerId) {
      last.endSample = p.endSample
      if (u) {
        last.g ??= new Group(u.length)
        last.g.add(u, w)
      }
      continue
    }
    let g: Group | null = null
    if (u) {
      g = new Group(u.length)
      g.add(u, w)
    }
    out.push({ speakerId: p.speakerId, startSample: p.startSample, endSample: p.endSample, g })
  }
  return out.map((o) => ({
    speakerId: o.speakerId,
    startSample: o.startSample,
    endSample: o.endSample,
    embedding: o.g ? o.g.mean() : null
  }))
}

function contentChars(s: string): number {
  return s.replace(/[\s\p{P}\p{S}]+/gu, '').length
}

/** 会后重切守卫（D-008）：至少 2 段、每段都有非空文本，且合计有效字数不低于原段的 65%（原段 ≥ 6 字时），否则保留原段不丢字 */
export function canReplaceResplit(originalText: string, partTexts: string[]): boolean {
  if (partTexts.length < 2 || partTexts.some((t) => !t.trim())) return false
  const origLen = contentChars(originalText)
  if (origLen >= 6) {
    const nextLen = partTexts.reduce((s, t) => s + contentChars(t), 0)
    if (nextLen < Math.ceil(origLen * 0.65)) return false
  }
  return true
}

export interface VoicedPart {
  start: number
  end: number
  v: Float32Array | null
}

/**
 * 句内切开的各段先算声纹，相邻且是同一个人的合回一段（少一次识别、转写上下文更完整）：
 * 没有声纹的短段跟随前一段；与当前段的平均相似度达到 SAME_SPEAKER 视为同一人（按有效时长加权，D-053）。
 */
export function mergeAdjacentParts(parts: VoicedPart[], sampleRate = 16000): VoicedPart[] {
  const out: Array<{ start: number; end: number; g: Group | null }> = []
  for (const p of parts) {
    const cur = out.at(-1)
    const u = p.v ? normalize(p.v) : null
    const w = segmentWeight(Math.round(((p.end - p.start) / sampleRate) * 1000))
    if (cur && (!u || !cur.g || cur.g.avg(u) >= SAME_SPEAKER)) {
      cur.end = p.end
      if (u) {
        cur.g ??= new Group(u.length)
        cur.g.add(u, w)
      }
      continue
    }
    let g: Group | null = null
    if (u) {
      g = new Group(u.length)
      g.add(u, w)
    }
    out.push({ start: p.start, end: p.end, g })
  }
  // 合并后的段用其各部分的平均向量（未归一化；归类时会再归一化）
  return out.map((o) => ({ start: o.start, end: o.end, v: o.g ? o.g.mean() : null }))
}

export const WINDOW_MS = 1500 // 句内找换人：每个窗口 1.5 秒
export const WINDOW_HOP_MS = 500 // 每 0.5 秒一个窗口
export const WINDOW_MIN_PART_MS = 1000 // 切出的段不短于 1 秒（更短的并入前一段）

/**
 * 句内按窗口找换人位置（D-025）：会议已经区分出几个人后，用这一句里每个窗口与各人的平均相似度（scores 按同一顺序），
 * 前后各平滑一个窗口取最像的人，在归属变化处（两个窗口中心的中点）切开；短于 minPart 的段并入前一段。
 * 比通用的分段模型可靠：它用上了本场已知的人数和每个人的声音（短句模拟对话：归对的时间 81% → 95%）。
 */
export function splitByWindows(start: number, end: number, wins: Array<{ center: number; scores: number[] }>, minPart: number): Array<{ start: number; end: number }> {
  if (wins.length < 2) return [{ start, end }]
  const k = wins[0].scores.length
  const label = wins.map((_, i) => {
    let best = 0
    let bestSum = -Infinity
    for (let j = 0; j < k; j++) {
      let sum = 0
      for (let t = Math.max(0, i - 1); t <= Math.min(wins.length - 1, i + 1); t++) sum += wins[t].scores[j]
      if (sum > bestSum) {
        bestSum = sum
        best = j
      }
    }
    return best
  })
  const parts: Array<{ start: number; end: number }> = []
  let cur = { start, end }
  for (let i = 1; i < wins.length; i++) {
    if (label[i] === label[i - 1]) continue
    const cut = Math.round((wins[i - 1].center + wins[i].center) / 2)
    if (cut <= cur.start || cut >= end) continue
    cur.end = cut
    parts.push(cur)
    cur = { start: cut, end }
  }
  parts.push(cur)
  const out: Array<{ start: number; end: number }> = []
  for (const p of parts) {
    const last = out.at(-1)
    if (last && p.end - p.start < minPart) last.end = p.end
    else out.push({ ...p })
  }
  if (out.length > 1 && out[0].end - out[0].start < minPart) {
    out[1].start = out[0].start
    out.shift()
  }
  return out
}
