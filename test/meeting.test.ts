// 会议模式（D-015）：分句、说话人聚类、纪要整理、Markdown 展示
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ALIGN_TOLERANCE, DENOISE_MAX_LAG, MEETING_VAD, MEETING_VAD_DENOISED, UtteranceSegmenter, alignPad, denoiseLagging, overloaded, planFeed, samplesToMs, snapCuts, splitByTurns, trimSilenceRange, turnsInUtterance } from '../src/main/meeting/segmenter.ts'
import { readFileSync } from 'node:fs'
import {
  AUTO_SPEAKERS,
  MAX_PROTOTYPES,
  OnlineClusterer,
  blendVoiceprint,
  canReplaceResplit,
  cosine,
  decodePrototypes,
  encodePrototypes,
  extractVoiceprint,
  findSuspiciousMixed,
  identifySpeakers,
  mergeAdjacentParts,
  mergeAssignedParts,
  mergePrototypes,
  normalize,
  printScore,
  regroup,
  resolveVoiceprintTarget,
  segmentWeight,
  splitByWindows,
  voiceprintScore,
  type ClusterItem
} from '../src/main/meeting/cluster.ts'
import { buildTranscript, chunkTranscript, formatClock, formatDuration, minutesHeader, cleanMinutesBody, exportMarkdown, generateDiagrams, generateMinutesBody, parseDiagrams, chunkNotesSystemPrompt, mergeNotesSystemPrompt } from '../src/main/meeting/minutes.ts'
import { renderMarkdown } from '../src/shared/markdown.ts'
import { normalizeLoudness } from '../src/main/meeting/enhance.ts'

const SR = 16000
const FRAME = 1600
const speech = (ms: number) => {
  const n = (ms / 1000) * SR
  const f = new Int16Array(n)
  for (let i = 0; i < n; i++) f[i] = Math.round(5000 * Math.sin((2 * Math.PI * 220 * i) / SR))
  return f
}
const silence = (ms: number) => new Int16Array((ms / 1000) * SR)

function feed(seg: UtteranceSegmenter, parts: Int16Array[]) {
  const out = []
  for (const p of parts) for (let off = 0; off < p.length; off += FRAME) out.push(...seg.push(p.subarray(off, off + FRAME)))
  return out
}

test('分句：停顿 0.6 秒切句，句首句尾留白，时间线连续', () => {
  const seg = new UtteranceSegmenter()
  const us = feed(seg, [silence(1000), speech(2000), silence(1000), speech(1500), silence(1000)])
  assert.equal(us.length, 2)
  assert.equal(samplesToMs(us[0].start), 800, '句首前留 200ms')
  assert.ok(Math.abs(samplesToMs(us[0].end) - 3300) <= 100, `第一句结束 ${samplesToMs(us[0].end)}ms`)
  assert.equal(us[0].pcm.length, us[0].end - us[0].start)
  assert.equal(samplesToMs(us[1].start), 3800)
})

test('分句：短停顿不切句；咳嗽一类的短声音不成句', () => {
  const seg = new UtteranceSegmenter()
  const us = feed(seg, [speech(1000), silence(400), speech(1000), silence(800), speech(200), silence(1000)])
  assert.equal(us.length, 1, '0.4 秒停顿属于同一句；0.2 秒的声音丢弃')
  assert.ok(samplesToMs(us[0].end - us[0].start) >= 2400)
})

test('分句：一直不停顿时 20 秒内切开，前后两句不重叠、不丢音频', () => {
  const seg = new UtteranceSegmenter()
  const us = [...feed(seg, [speech(45_000)]), ...seg.flush()]
  assert.ok(us.length >= 3)
  assert.ok(us.every((u) => samplesToMs(u.end - u.start) <= 20_300), '每句不超过约 20 秒')
  for (let i = 1; i < us.length; i++) assert.equal(us[i].start, us[i - 1].end, '首尾相接')
})

test('分句：中途加入的一路从时间线中间开始（startAt），句子位置与从头送入静音时相同（D-045）', () => {
  const offset = 30 * 60 * SR // 会议进行 30 分钟后才加入
  const late = new UtteranceSegmenter()
  late.startAt(offset)
  const us = feed(late, [silence(1000), speech(2000), silence(1000)])
  const ref = feed(new UtteranceSegmenter(), [silence(1000), speech(2000), silence(1000)])
  assert.equal(us.length, 1)
  assert.equal(us[0].start, ref[0].start + offset)
  assert.equal(us[0].end, ref[0].end + offset)
  assert.deepEqual(us[0].pcm, ref[0].pcm)
  assert.equal(late.position(), offset + 4 * SR)
})

test('分句：flush 输出正在说的一句', () => {
  const seg = new UtteranceSegmenter()
  assert.equal(feed(seg, [speech(1500)]).length, 0)
  const us = seg.flush()
  assert.equal(us.length, 1)
})

/** 造声纹：每个人一个随机方向，每句加噪声 */
function voices(n: number, dim = 64, seed = 7) {
  let s = seed
  const rnd = () => ((s = (s * 1103515245 + 12345) % 2 ** 31) / 2 ** 31) * 2 - 1
  const base = Array.from({ length: n }, () => Array.from({ length: dim }, rnd))
  return (who: number, noise = 0.35) => base[who].map((x) => x + noise * rnd())
}

test('在线归类：同一人归到一起，不同人新建', () => {
  const v = voices(3)
  const c = new OnlineClusterer()
  let next = 1
  const seq = [0, 1, 0, 2, 1, 0, 2, 2, 1]
  const keys = seq.map((who) => c.assign(v(who), () => next++).key)
  const byWho = new Map<number, Set<number>>()
  seq.forEach((who, i) => byWho.set(who, (byWho.get(who) ?? new Set()).add(keys[i])))
  for (const set of byWho.values()) assert.equal(set.size, 1, '同一人只有一个说话人编号')
  assert.equal(new Set(keys).size, 3)
})

/** 按最佳一一对应统计分对的段数 */
function accuracy(truth: number[], labels: number[]): number {
  const count = new Map<string, number>()
  truth.forEach((t, i) => count.set(`${t}|${labels[i]}`, (count.get(`${t}|${labels[i]}`) ?? 0) + 1))
  const used = new Set<string>()
  let ok = 0
  for (const [k, c] of [...count].sort((x, y) => y[1] - x[1])) {
    const [t, l] = k.split('|')
    if (used.has(`t${t}`) || used.has(`l${l}`)) continue
    used.add(`t${t}`)
    used.add(`l${l}`)
    ok += c
  }
  return ok
}

// 说话人回归数据（scripts/gen-speaker-fixture.cjs 生成，换声纹模型后重跑）：sr-data 真人中文，完整段 long 与 1～2.5 秒短句 short
const fixture = JSON.parse(readFileSync(new URL('./fixtures/speakers.json', import.meta.url), 'utf-8')).items as Array<{ spk: string; ch: string; kind: string; d: number; v: number[] }>
const longClips = fixture.filter((x) => x.kind === 'long')
const shortTurns = fixture.filter((x) => x.kind === 'short')
const speakerIds = [...new Set(fixture.map((x) => x.spk))].sort()
/** 原声完整段，t = 说话人序号（前 4 人） */
const fourSpeakers = longClips.filter((x) => x.ch === 'clean' && speakerIds.indexOf(x.spk) < 4).map((x) => ({ t: speakerIds.indexOf(x.spk), v: x.v }))

test('真实录音回归（完整段，原声与外放）：在线归类每组都分对；按人数整体归类全部分对', () => {
  for (const ch of ['clean', 'played']) {
    const name = ch
    const set = longClips.filter((x) => x.ch === ch).map((x) => ({ t: speakerIds.indexOf(x.spk), v: x.v }))
    const truth = set.map((x) => x.t)
    const people = new Set(truth).size
    const online = new OnlineClusterer()
    let next = 1
    const onlineLabels = set.map((x) => online.assign(x.v, () => next++).key)
    assert.equal(new Set(onlineLabels).size, people, `${name}：在线分出 ${new Set(onlineLabels).size} 人`)
    assert.equal(accuracy(truth, onlineLabels), set.length, `${name}：在线归类有错`)
    const items: ClusterItem[] = set.map((x, i) => ({ id: i, speaker: 1, v: x.v, durMs: 3000, locked: false }))
    const known = regroup(items, { expected: people, create: () => next++ })
    assert.equal(accuracy(truth, set.map((_, i) => known.assign.get(i)!)), set.length, `${name}：按人数归类仍有错`)
  }
})

test('会议短句模拟（真人中文 1～2.5 秒短句，原声与外放；单人/两人/三人）：按人数归类准确率全部 ≥ 90%', () => {
  const spks = [...new Set(shortTurns.map((x) => x.spk))].sort()
  const combos: string[][] = []
  const pick = (start: number, cur: string[], k: number) => {
    if (cur.length === k) return combos.push([...cur])
    for (let i = start; i < spks.length; i++) pick(i + 1, [...cur, spks[i]], k)
  }
  for (const k of [1, 2, 3]) pick(0, [], k)
  for (const ch of ['clean', 'played']) {
    for (const combo of combos) {
      const set = shortTurns.filter((x) => x.ch === ch && combo.includes(x.spk))
      if (set.length < 4) continue
      const truth = set.map((x) => combo.indexOf(x.spk))
      let next = 1000 // 新说话人编号不能与段里已有的编号（1）重复
      const items: ClusterItem[] = set.map((x, i) => ({ id: i, speaker: 1, v: x.v, durMs: x.d * 1000, locked: false }))
      const known = regroup(items, { expected: combo.length, create: () => next++ })
      const labels = set.map((_, i) => known.assign.get(i)!)
      if (combo.length === 1) assert.equal(new Set(labels).size, 1, `${ch} ${combo}：单人被拆开`)
      const acc = accuracy(truth, labels) / set.length
      assert.ok(acc >= 0.9, `${ch} ${combo.join('+')}：按人数准确率 ${acc.toFixed(2)}`)
    }
  }
})

test('一方只说两三句（真人短句）：按 2 人归类不会把说得少的一方并掉，准确率 ≥ 80%，≥ 90% 的占九成以上', () => {
  // 用户真实二人会议：一方只说了几句，旧的自动模式把它当零星碎句并进了主讲人（D-021）
  const spks = [...new Set(shortTurns.map((x) => x.spk))].sort()
  let total = 0
  let good = 0
  for (const ch of ['clean', 'played']) {
    for (const a of spks) {
      for (const b of spks) {
        const A = shortTurns.filter((x) => x.ch === ch && x.spk === a)
        const B = shortTurns.filter((x) => x.ch === ch && x.spk === b)
        if (a === b || A.length < 7) continue
        for (const m of [2, 3, 4]) {
          for (let off = 0; off + m <= B.length; off += m) {
            const set = [...A, ...B.slice(off, off + m)]
            let next = 1000
            const items: ClusterItem[] = set.map((x, i) => ({ id: i, speaker: 1, v: x.v, durMs: x.d * 1000, locked: false }))
            const r = regroup(items, { expected: 2, create: () => next++ })
            const labels = set.map((_, i) => r.assign.get(i)!)
            assert.equal(new Set(labels).size, 2, `${ch} ${a}+${b}[${off}:${m}]：只剩 1 人`)
            const acc = accuracy(set.map((x) => (x.spk === a ? 0 : 1)), labels) / set.length
            assert.ok(acc >= 0.8, `${ch} ${a}+${b}[${off}:${m}]：准确率 ${acc.toFixed(2)}`)
            total++
            if (acc >= 0.9) good++
          }
        }
      }
    }
  }
  assert.ok(good / total >= 0.9, `≥ 90% 的只有 ${good}/${total}`)
})

test('在线归类：已有参会人数那么多人时不再新建，归入最像的人', () => {
  const v = voices(3)
  const c = new OnlineClusterer()
  let next = 1
  const keys = [0, 1, 2, 2, 0].map((who) => c.assign(v(who), () => next++, 2).key)
  assert.equal(new Set(keys).size, 2)
})

test('没有参会人数（较早的会议）：保持现有归属，只计算每人的平均向量', () => {
  const set = fourSpeakers
  const items: ClusterItem[] = set.map((x, i) => ({ id: i, speaker: i % 3 === 0 ? 7 : 8, v: x.v, durMs: 3000, locked: false }))
  const r = regroup(items, { expected: null, create: () => 99 })
  for (const it of items) assert.equal(r.assign.get(it.id), it.speaker)
  assert.deepEqual([...r.means.keys()].sort(), [7, 8])
})

test('整体归类：按参会人数合并；手动指定的段与命名过的不同说话人不被并到一起；短段跟随', () => {
  const set = fourSpeakers
  let next = 100
  const items: ClusterItem[] = set.map((x, i) => ({ id: i, speaker: x.t + 1, v: x.v, durMs: 3000, locked: false }))
  const two = regroup(items, { expected: 2, create: () => next++ })
  assert.equal(new Set(two.assign.values()).size, 2, '指定 2 人时合并到 2 组')
  const locked = items.map((it) => (it.id === 0 ? { ...it, speaker: 4, locked: true } : it))
  const r = regroup(locked, { expected: 2, named: new Set([1, 2]), create: () => next++ })
  assert.equal(r.assign.get(0), 4, '手动指定的段不动')
  const sp1 = items.filter((it) => it.speaker === 1 && it.id !== 0).map((it) => r.assign.get(it.id))
  const sp2 = items.filter((it) => it.speaker === 2).map((it) => r.assign.get(it.id))
  assert.ok(!sp1.some((s) => sp2.includes(s)), '命名过的不同说话人不合并')
  const withShort = [...items, { id: 99, speaker: 3, v: null, durMs: 400, locked: false }]
  const r2 = regroup(withShort, { expected: 4, create: () => next++ })
  assert.equal(r2.assign.get(99), r2.assign.get(items.find((it) => it.speaker === 3)!.id), '没有声纹的短段跟随原说话人')
})

test('降噪跟不上（电脑忙）：落后超过 8 秒即改用原始录音分句，换门槛后时间线位置连续、照常分出句子', () => {
  assert.equal(DENOISE_MAX_LAG, 8 * 16000)
  assert.equal(denoiseLagging(10 * 16000, 9 * 16000), false)
  assert.equal(denoiseLagging(20 * 16000, 11 * 16000), true)
  const seg = new UtteranceSegmenter(MEETING_VAD_DENOISED)
  const tone = (n: number, amp: number) => Int16Array.from({ length: n }, (_, i) => Math.round(amp * Math.sin(i / 3)))
  seg.push(new Int16Array(16000)) // 1 秒静音
  seg.useVad(MEETING_VAD)
  assert.equal(seg.position(), 16000)
  const out = [...seg.push(new Int16Array(16000)), ...seg.push(tone(16000, 3000)), ...seg.push(new Int16Array(16000))]
  assert.equal(out.length, 1)
  assert.ok(out[0].start >= 2 * 16000 - 4000 && out[0].start < 2 * 16000, `句首 ${out[0].start}`)
})

test('处理积压（电脑忙）：排队的句子超过上限时不再做句内换人切分，优先保证转写跟上', () => {
  assert.equal(overloaded(0), false)
  assert.equal(overloaded(3), false)
  assert.equal(overloaded(4), true)
})

test('整体归类：会议刚开始、有声纹的句子比参会人数少时不报错，各句保持原归属', () => {
  let next = 100
  const items: ClusterItem[] = fourSpeakers.slice(0, 2).map((x, i) => ({ id: i, speaker: i + 1, v: x.v, durMs: 3000, locked: false }))
  const r = regroup(items, { expected: 4, create: () => next++ })
  for (const it of items) assert.equal(r.assign.get(it.id), it.speaker)
  const one = regroup(items.slice(0, 1), { expected: 3, create: () => next++ })
  assert.equal(one.assign.get(0), 1)
})

test('声纹认人（真人短句，原声/外放/跨通道）：用整组声音按自身一致度认，每组 3 句以上全部认出；不认错；没保存过的人不被认成别人', () => {
  const spks = [...new Set(shortTurns.map((x) => x.spk))].sort()
  const mean = (vs: number[][]) => {
    const us = vs.map((v) => normalize(v))
    return Float32Array.from(us[0], (_, k) => us.reduce((t, u) => t + u[k], 0) / us.length)
  }
  const chs = [['clean', 'clean'], ['played', 'played'], ['clean', 'played'], ['played', 'clean']]
  let checked = 0
  for (const [ech, tch] of chs) {
    const prints: Array<{ id: number; vector: Float32Array; spk: string }> = []
    const tests = new Map<string, number[][]>()
    spks.forEach((spk, id) => {
      const e = shortTurns.filter((x) => x.spk === spk && x.ch === ech).map((x) => x.v)
      const t = shortTurns.filter((x) => x.spk === spk && x.ch === tch).map((x) => x.v)
      if (e.length < 3) return
      const half = Math.ceil(e.length / 2)
      prints.push({ id, vector: mean(ech === tch ? e.slice(0, half) : e), spk })
      tests.set(spk, ech === tch ? t.slice(half) : t)
    })
    for (const [a, ta] of tests) {
      for (const [b, tb] of tests) {
        if (a >= b || ta.length < 3 || tb.length < 3) continue
        const groups = [
          { key: 1, mean: mean(ta), n: ta.length },
          { key: 2, mean: mean(tb), n: tb.length }
        ]
        const all = identifySpeakers(groups, prints)
        assert.equal(prints.find((p) => p.id === all.get(1))?.spk, a, `${ech}→${tch} ${a}+${b}：${a} 没认出`)
        assert.equal(prints.find((p) => p.id === all.get(2))?.spk, b, `${ech}→${tch} ${a}+${b}：${b} 没认出`)
        const withoutB = identifySpeakers(groups, prints.filter((p) => p.spk !== b))
        assert.ok(!withoutB.has(2), `${ech}→${tch}：没保存过的 ${b} 被认成了别人`)
        checked++
      }
    }
  }
  assert.ok(checked >= 10)
})

test('声纹认人：一个声纹只给一个人；本场已用过的不再给；不到 3 句不认；声纹更新为加权平均', () => {
  const set = fourSpeakers
  const a = set.filter((x) => x.t === 0).map((x) => normalize(x.v))
  const print = Float32Array.from(a[0], (_, k) => (a[0][k] + a[1][k]) / 2)
  const prints = [{ id: 7, vector: print }]
  const g = (key: number, vs: Float32Array[]) => ({ key, mean: Float32Array.from(vs[0], (_, k) => vs.reduce((t, v) => t + v[k], 0) / vs.length), n: vs.length })
  const both = identifySpeakers([g(1, [a[2], a[0], a[1]]), g(2, [a[2], a[1], a[0]])], prints)
  assert.equal(both.size, 1, '同一声纹只给一个人')
  assert.equal(identifySpeakers([g(1, [a[2], a[0], a[1]])], prints, new Set([7])).size, 0, '本场已用过')
  assert.equal(identifySpeakers([g(1, [a[2], a[0]])], prints).size, 0, '两句不认')
  assert.ok(printScore(print, print) > 0.999)
  const blended = blendVoiceprint(print, 2, a[2], 1)
  assert.ok(Math.abs(blended[0] - (print[0] * 2 + a[2][0]) / 3) < 1e-6)
  assert.ok(cosine(a[0], a[0]) > 0.999)
})

test('自动人数（D-042，真人短句，原声与外放；1～4 人的全部组合）：人数全部判对，单人不被拆开', () => {
  const spks = [...new Set(shortTurns.map((x) => x.spk))].sort()
  const combos: string[][] = []
  const pick = (start: number, cur: string[], k: number) => {
    if (cur.length === k) return combos.push([...cur])
    for (let i = start; i < spks.length; i++) pick(i + 1, [...cur, spks[i]], k)
  }
  for (const k of [1, 2, 3, 4]) pick(0, [], k)
  let checked = 0
  for (const ch of ['clean', 'played']) {
    for (const combo of combos) {
      const set = shortTurns.filter((x) => x.ch === ch && combo.includes(x.spk))
      let next = 1000
      const items: ClusterItem[] = set.map((x, i) => ({ id: i, speaker: 1, v: x.v, durMs: x.d * 1000, locked: false }))
      const r = regroup(items, { expected: AUTO_SPEAKERS, create: () => next++ })
      const labels = set.map((_, i) => r.assign.get(i)!)
      assert.equal(new Set(labels).size, combo.length, `${ch} ${combo.join('+')}：判成 ${new Set(labels).size} 人`)
      assert.ok(accuracy(set.map((x) => combo.indexOf(x.spk)), labels) / set.length >= 0.9, `${ch} ${combo.join('+')}：归属准确率不到 90%`)
      checked++
    }
  }
  assert.ok(checked >= 30)
})

test('整体归类：同一个命名过的人的句子不会被拆成几个人（自动与已知人数）', () => {
  const spks = [...new Set(shortTurns.map((x) => x.spk))].sort()
  const A = shortTurns.filter((x) => x.ch === 'clean' && x.spk === spks[1])
  const B = shortTurns.filter((x) => x.ch === 'clean' && x.spk === spks[2])
  const odd = shortTurns.filter((x) => x.ch === 'clean' && x.spk === spks[0])[0] // 声音不像、但被标在 A 名下的一句
  const set = [...A, odd, ...B]
  const items: ClusterItem[] = set.map((x, i) => ({ id: i, speaker: i <= A.length ? 1 : 2, v: x.v, durMs: x.d * 1000, locked: false }))
  for (const expected of [AUTO_SPEAKERS, 2]) {
    let next = 1000
    const r = regroup(items, { expected, named: new Set([1]), create: () => next++ })
    assert.equal(next, 1000, `人数 ${expected}：多建了说话人`)
    assert.equal(r.assign.get(A.length), 1, `人数 ${expected}：命名过的句子被拆走`)
  }
})

test('整体归类：会中起过名的人组里混进的别人的句子能被纠正出来，名字留在本人那组（已知人数与自动）', () => {
  // 真实三人会议：给一个人起名时他的组里已混进另一人的句子，之后在线归类又不断归进来；起名的组不能因此锁死
  const spks = [...new Set(shortTurns.map((x) => x.spk))].sort()
  const A = shortTurns.filter((x) => x.ch === 'clean' && x.spk === spks[1])
  const B = shortTurns.filter((x) => x.ch === 'clean' && x.spk === spks[0])
  const C = shortTurns.filter((x) => x.ch === 'clean' && x.spk === spks[2])
  const set = [...A, ...C, ...B]
  const items: ClusterItem[] = set.map((x, i) => ({ id: i, speaker: i < A.length + C.length ? 1 : 2, v: x.v, durMs: x.d * 1000, locked: false }))
  for (const expected of [3, AUTO_SPEAKERS]) {
    let next = 1000
    const r = regroup(items, { expected, named: new Set([1]), create: () => next++ })
    const of = (xs: typeof A, from: number) => xs.map((_, i) => r.assign.get(from + i))
    assert.ok(of(A, 0).every((s) => s === 1), `人数 ${expected}：名字没有留在本人那组`)
    const c = of(C, A.length)
    assert.ok(c.every((s) => s === c[0] && s !== 1 && s !== 2), `人数 ${expected}：混进的句子没有分出来 ${c}`)
    assert.ok(of(B, A.length + C.length).every((s) => s === 2))
  }
})

test('自动人数：只说两句的组不单算一个人；用户命名过的说话人句子再少也保留', () => {
  const spks = [...new Set(shortTurns.map((x) => x.spk))].sort()
  const A = shortTurns.filter((x) => x.ch === 'clean' && x.spk === spks[1])
  const B = shortTurns.filter((x) => x.ch === 'clean' && x.spk === spks[0]).slice(0, 2)
  const set = [...A, ...B]
  let next = 1000
  const items: ClusterItem[] = set.map((x, i) => ({ id: i, speaker: i < A.length ? 1 : 2, v: x.v, durMs: x.d * 1000, locked: false }))
  assert.equal(new Set(regroup(items, { expected: AUTO_SPEAKERS, create: () => next++ }).assign.values()).size, 1, '两句不单算一个人')
  const named = regroup(items, { expected: AUTO_SPEAKERS, named: new Set([2]), create: () => next++ })
  assert.equal(new Set(named.assign.values()).size, 2, '命名过的人保留')
  assert.ok(set.every((x, i) => (named.assign.get(i) === named.assign.get(A.length)) === (i >= A.length)), '命名过的人的句子归属不变')
})

test('纪要：转写稿合并同一人连续发言、时间格式、长会议分段', () => {
  const lines = buildTranscript([
    { startMs: 0, speaker: '张三', text: '我们开始吧。' },
    { startMs: 3000, speaker: '张三', text: '今天讨论上线时间。' },
    { startMs: 65_000, speaker: '李四', text: 'OK' },
    { startMs: 66_000, speaker: '李四', text: 'no problem' }
  ])
  assert.deepEqual(lines, ['[00:00] 张三：我们开始吧。今天讨论上线时间。', '[01:05] 李四：OK no problem'])
  assert.equal(formatClock(3_725_000), '1:02:05')
  assert.equal(formatDuration(3_900_000), '1 小时 5 分')
  assert.equal(formatDuration(30_000), '30 秒')
  const chunks = chunkTranscript(Array.from({ length: 10 }, (_, i) => `第 ${i} 行 ${'字'.repeat(40)}`), 200)
  assert.ok(chunks.length >= 3 && chunks.every((c) => c.length <= 200))
})

test('纪要：头部本地生成；模型输出去掉围栏和一级标题；导出按标签页分开（纪要 / 转写）', () => {
  const header = minutesHeader({ title: '周会', startedAt: new Date(2026, 9, 15, 14, 5).getTime(), durationMs: 1_800_000, speakers: ['张三', '李四'] })
  assert.match(header, /^# 周会\n/)
  assert.match(header, /2026-10-15 14:05/)
  assert.match(header, /参会人：\*\*张三\*\*、\*\*李四\*\*/)
  assert.equal(cleanMinutesBody('```markdown\n# 纪要\n## 决议\n- 无\n```'), '## 决议\n- 无')
  const meta = { title: '周会', startedAt: new Date(2026, 9, 15, 14, 5).getTime(), durationMs: 1_800_000, speakers: ['张三', '李四'] }
  // 纪要页：只导出纪要本身（已含信息头部），不带完整记录
  const minutesMd = exportMarkdown('minutes', meta, '# 周会\n\n- 时间：…\n\n## 决议\n- 无', ['[00:00] 张三：好'])
  assert.equal(minutesMd, '# 周会\n\n- 时间：…\n\n## 决议\n- 无\n')
  // 转写页：信息头部 + 完整记录；纪要没生成也照常导出
  const transcriptMd = exportMarkdown('transcript', meta, null, ['[00:00] 张三：好', '[00:10] 李四：行'])
  assert.match(transcriptMd, /^# 周会\n/)
  assert.match(transcriptMd, /参会人：\*\*张三\*\*、\*\*李四\*\*\n\n## 完整记录\n\n\[00:00\] 张三：好\n\n\[00:10\] 李四：行\n$/)
})

test('Markdown 展示：标题、列表、任务、粗体；HTML 被转义', () => {
  const html = renderMarkdown('## 决议\n- **上线**时间定在周五\n- [ ] 写文档（负责人：张三）\n\n<script>x</script>')
  assert.match(html, /<h2>决议<\/h2>/)
  assert.match(html, /<li><strong>上线<\/strong>时间定在周五<\/li>/)
  assert.match(html, /<li class="task">写文档（负责人：张三）<\/li>/)
  assert.match(html, /&lt;script&gt;/)
})

test('句内换人：按轮次切开；碎片并入前一段且不再按标签合并；只有一人时整句', () => {
  const k = (sec: number) => Math.round(sec * SR)
  const T = (a: number, b: number, s: number): [number, number, number] => [k(a), k(b), s]
  const base = k(100)
  // 真人录音实测：A 说到 2.3 秒，B 从 2.45 秒接话；局部标签把 A 的开头和 B 标成了同一个（1），中间碎片标成 2
  const parts = splitByTurns(base, base + k(5.9), [T(0.2, 1.36, 1), T(1.53, 2.26, 2), T(2.11, 5.75, 1)])
  assert.equal(parts.length, 2)
  assert.equal(parts[0].start, base)
  assert.equal(parts[1].end, base + k(5.9))
  assert.equal(parts[0].end, parts[1].start)
  assert.ok(Math.abs(parts[0].end - (base + k(2.11))) < 2, '在后一人开口处切开')
  // 两人之间有空隙：切在中点
  const two = splitByTurns(0, k(10.6), [T(0.2, 6.43, 0), T(6.61, 10.27, 1)])
  assert.equal(two.length, 2)
  assert.ok(Math.abs(two[0].end - k(6.52)) < 2)
  // 一个人：整句
  assert.deepEqual(splitByTurns(0, k(3), [T(0.15, 2.9, 1)]), [{ start: 0, end: k(3) }])
  assert.deepEqual(splitByTurns(0, k(3), []), [{ start: 0, end: k(3) }])
  // 开头的碎片并入后一段
  assert.deepEqual(splitByTurns(0, k(4), [T(0, 0.5, 3), T(0.6, 3.8, 1)]), [{ start: 0, end: k(4) }])
})

test('句内各段：同一人的相邻段合回，不同人保持分开；短段跟随前一段', () => {
  const v = voices(2)
  const f = (x: number[]) => Float32Array.from(x)
  const merged = mergeAdjacentParts([
    { start: 0, end: 10, v: f(v(0)) },
    { start: 10, end: 20, v: f(v(0)) },
    { start: 20, end: 22, v: null },
    { start: 22, end: 30, v: f(v(1)) }
  ])
  assert.deepEqual(merged.map((m) => [m.start, m.end]), [[0, 22], [22, 30]])
  assert.ok(merged.every((m) => m.v))
})

test('带参考上下文的换人检测：轮次换算到句内并裁掉句外部分', () => {
  // 上下文从 100 开始，句子是 [500, 900)
  const t = turnsInUtterance(100, 500, 900, [[0, 300, 0], [350, 650, 1], [650, 900, 0]])
  assert.deepEqual(t, [[0, 250, 1], [250, 400, 0]])
})

test('边录边降噪接入分句：输出按时间线对齐，重叠丢掉、缺口用原始录音补、不超过录音结尾', () => {
  const pcm = (at: number, n: number) => ({ at, pcm: Int16Array.from({ length: n }, (_, i) => at + i) })
  const pcmOf = (steps: ReturnType<typeof planFeed>) => steps.map((s) => ('pcm' in s ? [s.pcm[0], s.pcm.length] : s.raw))
  assert.deepEqual(pcmOf(planFeed(0, pcm(0, 7000), 8000)), [[0, 7000]], '降噪输出落后于输入：只送已输出的部分')
  assert.deepEqual(pcmOf(planFeed(7000, pcm(7000, 8000), 16000)), [[7000, 8000]])
  assert.deepEqual(pcmOf(planFeed(8000, null, 16000)), [[8000, 16000]], '降噪失败：用原始录音')
  assert.deepEqual(pcmOf(planFeed(16000, pcm(12000, 6000), 18000)), [[16000, 2000]], '与已送入重叠：丢掉重叠部分')
  assert.deepEqual(pcmOf(planFeed(16000, pcm(20000, 1000), 24000)), [[16000, 20000], [20000, 1000]], '进程重启后从新位置开始：缺口用原始录音补')
  assert.deepEqual(pcmOf(planFeed(16000, pcm(16000, 4000), 18000)), [[16000, 2000]], '收尾补出的空白不超过录音结尾')
  assert.deepEqual(planFeed(18000, pcm(18000, 0), 18000), [])
})

test('识别前音量归一：小声放大到正常水平、最多 30 dB、不削顶；正常音量不变', () => {
  const tone = (amp: number) => Int16Array.from({ length: 16000 }, (_, i) => Math.round(amp * Math.sin(i / 5)))
  const rms = (x: Int16Array) => Math.sqrt(x.reduce((t, v) => t + v * v, 0) / x.length)
  const quiet = normalizeLoudness(tone(300))
  assert.ok(Math.abs(rms(quiet) - 3000) < 50, `小声放大到约 3000（实际 ${rms(quiet).toFixed(0)}）`)
  assert.ok(rms(normalizeLoudness(tone(20))) < 20 * 31.7 / Math.SQRT2 + 1, '最多放大 30 dB')
  const spiky = tone(300)
  spiky[100] = 20000
  assert.ok(Math.max(...normalizeLoudness(spiky)) <= 30000, '峰值不削顶')
  const loud = tone(6000)
  assert.equal(normalizeLoudness(loud), loud, '正常音量不处理')
})

test('降噪后分句参数：远处小声的句子能分出来，纯底噪不误触发', () => {
  const seg = new UtteranceSegmenter(MEETING_VAD_DENOISED)
  const noise = (ms: number, amp: number) => Int16Array.from({ length: (ms / 1000) * SR }, () => Math.round((Math.random() * 2 - 1) * amp))
  const far = (ms: number) => Int16Array.from({ length: (ms / 1000) * SR }, (_, i) => Math.round(200 * Math.sin((2 * Math.PI * 220 * i) / SR) + (Math.random() * 2 - 1) * 15))
  const out = feed(seg, [noise(3000, 15), far(1500), noise(1500, 15), far(1200), noise(3000, 15)])
  assert.equal(out.length, 2, '两句远处小声的话（RMS 约 140，底噪约 9）都分出来')
  const quiet = feed(new UtteranceSegmenter(MEETING_VAD_DENOISED), [noise(10000, 30)])
  assert.equal(quiet.length, 0, '纯底噪不成句')
})

test('句内切点挪到附近最安静处：落在字中间的切点移到两人之间的停顿里，不超出范围、单段不动', () => {
  // 1.2 秒语音 + 0.08 秒停顿 + 1.5 秒语音；按窗口找到的切点落在后一个人开口后 0.15 秒（字中间）
  const pcm = new Int16Array([...speech(1200), ...silence(80), ...speech(1500)])
  const at = 5 * SR // 这句话在会议时间线上的起点
  const gapMid = at + (1240 / 1000) * SR
  const cut = at + (1430 / 1000) * SR
  const out = snapCuts([{ start: at, end: cut }, { start: cut, end: at + pcm.length }], pcm, at)
  assert.ok(Math.abs(out[0].end - gapMid) <= SR * 0.04, `切点 ${(out[0].end - at) / 16}ms`)
  assert.equal(out[1].start, out[0].end)
  assert.equal(out[0].start, at)
  assert.equal(out[1].end, at + pcm.length)
  // 停顿在挪动范围（0.25 秒）之外：留在范围内
  const far = snapCuts([{ start: at, end: at + SR * 2 }, { start: at + SR * 2, end: at + pcm.length }], pcm, at)
  assert.ok(Math.abs(far[0].end - (at + SR * 2)) <= SR * 0.25)
  assert.deepEqual(snapCuts([{ start: at, end: at + pcm.length }], pcm, at), [{ start: at, end: at + pcm.length }])
})

test('句内按窗口找换人：归属变化处切开、单个窗口的抖动被平滑、短段并入前一段', () => {
  const win = (labels: number[]) => labels.map((l, i) => ({ center: 12000 + i * 8000, scores: l === 0 ? [0.6, 0.2] : [0.2, 0.6] }))
  // A A A B B B B：在第 3、4 个窗口中心之间切开
  assert.deepEqual(splitByWindows(0, 70000, win([0, 0, 0, 1, 1, 1, 1]), 16000), [
    { start: 0, end: 32000 },
    { start: 32000, end: 70000 }
  ])
  // 中间单个窗口抖动（A A B A A）不切
  assert.deepEqual(splitByWindows(0, 56000, win([0, 0, 1, 0, 0]), 16000), [{ start: 0, end: 56000 }])
  // 只有一个窗口、或全是同一人：整句
  assert.deepEqual(splitByWindows(0, 30000, win([1]), 16000), [{ start: 0, end: 30000 }])
  // 末尾不足 1 秒的一段并入前一段
  const parts = splitByWindows(0, 60000, win([0, 0, 0, 0, 0, 1, 1]), 30000)
  assert.equal(parts.length, 1)
})

test('句内按窗口找换人（真人短句模拟接话）：比整句归一个人分对更多时间', () => {
  // 用真人短句声纹拼一句“A 说完 B 立刻接话”：每个窗口取相应说话人的一段声纹
  const spk = [...new Set(shortTurns.map((x) => x.spk))].sort()
  const a = shortTurns.filter((x) => x.ch === 'clean' && x.spk === spk[0])
  const b = shortTurns.filter((x) => x.ch === 'clean' && x.spk === spk[1])
  const online = new OnlineClusterer()
  for (const x of a.slice(0, 3)) online.seed(0, x.v)
  for (const x of b.slice(0, 3)) online.seed(1, x.v)
  const seq = [...a.slice(3, 7).map(() => 0), ...b.slice(3, 7).map(() => 1)]
  const wins = seq.map((who, i) => {
    const v = (who === 0 ? a : b)[3 + (i % 4)].v
    const sc = online.scores(v, 2).sort((x, y) => x.key - y.key)
    return { center: 12000 + i * 8000, scores: sc.map((x) => x.sim) }
  })
  const parts = splitByWindows(0, 12000 + seq.length * 8000, wins, 16000)
  assert.equal(parts.length, 2, `切成 ${parts.length} 段`)
  assert.ok(Math.abs(parts[0].end - (12000 + 3.5 * 8000)) <= 8000, `切点 ${parts[0].end}`)
})

test('两路对齐（D-033）：落后会议时间线超过容差才补静音，补到与时间线对齐', () => {
  // 刚开始：应用声音晚到 1 秒，第一块 0.1 秒
  assert.equal(alignPad(0, 1600, 16000 + 1600), 16000)
  // 正常采集的抖动（落后不到 0.25 秒）不补
  assert.equal(alignPad(16000, 1600, 16000 + 1600 + ALIGN_TOLERANCE - 1), 0)
  // 进程重启的缺口：补齐
  assert.equal(alignPad(32000, 1600, 64000), 64000 - 32000 - 1600)
  // 比时间线超前（采集早到一点）：不动
  assert.equal(alignPad(20000, 1600, 16000), 0)
})

// —— 长会议纪要：均分、并发、逐层汇总、断点续做 ——

const line = (i: number, len = 100) => `[${String(i).padStart(4, '0')}] 张三：${'字'.repeat(len)}`

test('chunkTranscript：按总长度均分，不出现“一大段 + 一小段”', () => {
  // 约 12.5k 字、上限 12k：原来切成 11.9k + 0.5k，现在两段大致相等
  const lines = Array.from({ length: 120 }, (_, i) => line(i))
  const chunks = chunkTranscript(lines, 12_000)
  assert.equal(chunks.length, 2)
  assert.ok(chunks.every((c) => c.length <= 12_000))
  assert.ok(Math.abs(chunks[0].length - chunks[1].length) < 300, chunks.map((c) => c.length).join(','))
  assert.equal(chunks.join('\n'), lines.join('\n')) // 不丢不重、顺序不变
  assert.deepEqual(chunkTranscript([], 100), [])
  // 单行超过上限：单独成段，不拆开
  assert.deepEqual(chunkTranscript(['短', '长'.repeat(50), '短'], 20), ['短', '长'.repeat(50), '短'])
})

type Call = { kind: 'notes' | 'merge' | 'minutes'; user: string }
function fakeModel(opts: { notesLen?: number; fail?: (c: Call, n: number) => Error | null; delayMs?: number } = {}) {
  const calls: Call[] = []
  let inFlight = 0
  let maxInFlight = 0
  const complete = async (system: string, user: string) => {
    const kind: Call['kind'] = system === chunkNotesSystemPrompt() ? 'notes' : system === mergeNotesSystemPrompt() ? 'merge' : 'minutes'
    const c = { kind, user }
    calls.push(c)
    const nth = calls.filter((x) => x.kind === kind).length // 调用开始时就定下序号（并发时等完再数会乱）
    inFlight++
    maxInFlight = Math.max(maxInFlight, inFlight)
    try {
      await new Promise((r) => setTimeout(r, opts.delayMs ?? 5))
      const err = opts.fail?.(c, nth)
      if (err) throw err
      return kind === 'minutes' ? '## 决议\n- 无' : '要'.repeat(opts.notesLen ?? 200)
    } finally {
      inFlight--
    }
  }
  return { complete, calls, maxInFlight: () => maxInFlight }
}

test('generateMinutesBody：短会议一次生成；长会议先并发整理各段（最多 3 个同时），再汇总', async () => {
  const short = fakeModel()
  assert.equal(await generateMinutesBody([line(1)], ['张三'], { complete: short.complete }), '## 决议\n- 无')
  assert.deepEqual(short.calls.map((c) => c.kind), ['minutes'])

  const long = fakeModel()
  const stages: string[] = []
  const lines = Array.from({ length: 500 }, (_, i) => line(i)) // 约 5.4 万字 → 5 段
  await generateMinutesBody(lines, ['张三'], { complete: long.complete, progress: (s) => stages.push(s) })
  assert.deepEqual(long.calls.map((c) => c.kind), ['notes', 'notes', 'notes', 'notes', 'notes', 'minutes'])
  assert.equal(long.maxInFlight(), 3)
  assert.ok(stages.includes('正在整理各段（5/5）…') && stages.at(-1) === '正在生成会议纪要…', stages.join(' | '))
})

test('generateMinutesBody：concurrency 1 时各段串行整理（本地模型一次通常只能算一个请求）', async () => {
  const m = fakeModel()
  const lines = Array.from({ length: 500 }, (_, i) => line(i)) // 约 5.4 万字 → 5 段
  await generateMinutesBody(lines, ['张三'], { complete: m.complete, concurrency: 1 })
  assert.deepEqual(m.calls.map((c) => c.kind), ['notes', 'notes', 'notes', 'notes', 'notes', 'minutes'])
  assert.equal(m.maxInFlight(), 1)
})

test('generateMinutesBody：maxChars 传小值（本机模型的 4k 上下文）时每次请求输入都不超过它', async () => {
  const m = fakeModel({ notesLen: 600 })
  const lines = Array.from({ length: 300 }, (_, i) => line(i)) // 约 3.2 万字 → 11 段
  await generateMinutesBody(lines, ['张三'], { complete: m.complete, concurrency: 1, maxChars: 3_000 })
  assert.ok(m.calls.every((c) => c.user.length <= 3_000 + 200), m.calls.map((c) => c.user.length).join(','))
  assert.equal(m.calls.filter((c) => c.kind === 'notes').length, chunkTranscript(lines, 3_000).length)
  assert.equal(m.maxInFlight(), 1)
})

test('generateMinutesBody：各段提要合起来超过上限时逐层合并，最后一次请求不超过上限', async () => {
  const m = fakeModel({ notesLen: 3_000 }) // 每段提要 3000 字，十几段合起来 4 万多字
  const lines = Array.from({ length: 1_400 }, (_, i) => line(i))
  await generateMinutesBody(lines, ['张三'], { complete: m.complete })
  const kinds = m.calls.map((c) => c.kind)
  assert.equal(kinds.filter((k) => k === 'notes').length, chunkTranscript(lines, 12_000).length)
  assert.ok(kinds.includes('merge'))
  assert.equal(kinds.at(-1), 'minutes')
  assert.ok(m.calls.every((c) => c.user.length <= 12_000 + 200), m.calls.map((c) => c.user.length).join(','))
})

test('generateMinutesBody：失败后重试只补没完成的段；遇到 429 等一会儿自动重试', async () => {
  const lines = Array.from({ length: 500 }, (_, i) => line(i))
  const cache = new Map<string, string>()
  const first = fakeModel({ fail: (c, n) => (c.kind === 'notes' && n === 4 ? new Error('LLM_HTTP_500: boom') : null) })
  await assert.rejects(generateMinutesBody(lines, ['张三'], { complete: first.complete, cache }), /LLM_HTTP_500/)
  const second = fakeModel()
  await generateMinutesBody(lines, ['张三'], { complete: second.complete, cache })
  // 第一次已完成的段不再请求（同时在跑的段也做完存下了）
  assert.deepEqual(second.calls.map((c) => c.kind), ['notes', 'minutes'], second.calls.map((c) => c.kind).join(','))

  const limited = fakeModel({ fail: (c, n) => (c.kind === 'minutes' && n === 1 ? new Error('LLM_HTTP_429: too many requests') : null) })
  assert.equal(await generateMinutesBody([line(1)], [], { complete: limited.complete, retryDelaysMs: [1] }), '## 决议\n- 无')
  assert.equal(limited.calls.length, 2)
})

// —— 图表（D-048）——

test('parseDiagrams：标题 + mermaid 围栏、无标题兜底、识别不出的块丢弃、NONE 为空、最多 3 张', () => {
  const one = parseDiagrams(
    [
      '### 报销流程',
      '```mermaid',
      'flowchart TD',
      '  A[提交] --> B[审批]',
      '```',
      '',
      '### 系统调用',
      '```mermaid',
      'sequenceDiagram',
      '  A->>B: 请求',
      '```',
      '分析完毕。'
    ].join('\n')
  )
  assert.deepEqual(one.map((d) => [d.title, d.code.split('\n')[0]]), [
    ['报销流程', 'flowchart TD'],
    ['系统调用', 'sequenceDiagram']
  ])
  // 标题与围栏之间隔一个空行也认
  assert.equal(parseDiagrams('### t\n\n```mermaid\npie title a\n```')[0].title, 't')
  // 没有标题的围栏兜底命名
  assert.deepEqual(parseDiagrams('```mermaid\ngantt\n今天 :a, 1d\n```').map((d) => d.title), ['图表 1'])
  // 第一行不是认识的图类型的丢弃；不是 mermaid 围栏的不管
  assert.deepEqual(parseDiagrams('```mermaid\n这是说明文字\n```'), [])
  assert.deepEqual(parseDiagrams('```js\nflowchart TD\n```'), [])
  assert.deepEqual(parseDiagrams('NONE'), [])
  assert.deepEqual(parseDiagrams(''), [])
  // 超过上限截断
  const many = parseDiagrams(Array.from({ length: 5 }, (_, i) => `### 图${i}\n\`\`\`mermaid\nflowchart TD\n\`\`\``).join('\n'))
  assert.equal(many.length, 3)
})

test('generateDiagrams：从纪要提炼图表；模型输出 NONE 时为空', async () => {
  const calls: Array<[string, string]> = []
  const charts = '### 流程\n```mermaid\nflowchart TD\n  A[需求] --> B[上线]\n```'
  const out = await generateDiagrams('# 会议\n- 讨论了流程', {
    complete: async (system, user) => (calls.push([system, user]), charts)
  })
  assert.deepEqual(out, [{ title: '流程', code: 'flowchart TD\n  A[需求] --> B[上线]' }])
  assert.match(calls[0][0], /会议内容分析/)
  assert.match(calls[0][1], /<transcript>/)
  assert.deepEqual(await generateDiagrams('纪要', { complete: async () => 'NONE' }), [])
})

// —— 声纹准确率优化（D-053）——

test('时长加权（D-053）：长句权重高于短碎句，且有上限不被单条长独白垄断', () => {
  assert.ok(segmentWeight(900) < segmentWeight(3000))
  assert.equal(segmentWeight(3000), 1)
  assert.equal(segmentWeight(6000), 2)
  assert.equal(segmentWeight(20000), 2)
  // 同一人有 3 句长句 + 2 句偏噪短句：加权均值更靠近长句而非被短句均分拉偏
  const spks = [...new Set(shortTurns.map((x) => x.spk))].sort()
  const a = shortTurns.filter((x) => x.ch === 'clean' && x.spk === spks[0]).slice(0, 3)
  const noise = shortTurns.filter((x) => x.ch === 'clean' && x.spk === spks[1]).slice(0, 2)
  const items: ClusterItem[] = [
    ...a.map((x, i) => ({ id: i, speaker: 1, v: x.v, durMs: 5500, locked: false })),
    ...noise.map((x, i) => ({ id: 10 + i, speaker: 1, v: x.v, durMs: 900, locked: false }))
  ]
  const weighted = regroup(items, { expected: null, create: () => 99 }).means.get(1)!
  const pureA = normalize(a[0].v)
  const pureB = normalize(noise[0].v)
  assert.ok(cosine(weighted, pureA) > cosine(weighted, pureB) + 0.15)
})

test('纯净声纹提取（D-053）：剔除组里混进的异人脏句后再算声纹，防污染', () => {
  const spks = [...new Set(shortTurns.map((x) => x.spk))].sort()
  const A = shortTurns.filter((x) => x.ch === 'clean' && x.spk === spks[0])
  const B = shortTurns.filter((x) => x.ch === 'clean' && x.spk === spks[1])
  const cleanRef = extractVoiceprint(A.slice(0, 6).map((x) => ({ v: x.v, durMs: 3000 })))!
  // 模拟组里混进了 2 句 B 的话
  const contaminated = [
    ...A.slice(0, 6).map((x) => ({ v: x.v, durMs: 3000 })),
    ...B.slice(0, 2).map((x) => ({ v: x.v, durMs: 1200 }))
  ]
  const extracted = extractVoiceprint(contaminated)!
  // 与纯 A 高度一致、与 B 的相似度明显低于简单平均
  const naive = Float32Array.from(cleanRef, (_, d) => contaminated.reduce((s, it) => s + normalize(it.v)[d], 0) / contaminated.length)
  assert.ok(printScore(extracted, cleanRef) > printScore(naive, cleanRef), '剔除离群后更接近纯净本人')
  assert.ok(printScore(extracted, normalize(B[0].v)) < printScore(naive, normalize(B[0].v)), '剔除离群后离混入的别人更远')
})

test('多原型声纹与序列化（D-053）：跨信道保留独立原型、相似原型融合、最多 MAX_PROTOTYPES 个', () => {
  const spks = [...new Set(shortTurns.map((x) => x.spk))].sort()
  const cleanA = extractVoiceprint(shortTurns.filter((x) => x.ch === 'clean' && x.spk === spks[0]).map((x) => ({ v: x.v, durMs: 3000 })))!
  const playedA = extractVoiceprint(shortTurns.filter((x) => x.ch === 'played' && x.spk === spks[0]).map((x) => ({ v: x.v, durMs: 3000 })))!
  // 极其接近的向量直接融合，不膨胀数量
  const same = mergePrototypes([cleanA], cleanA)
  assert.equal(same.length, 1)
  // 跨信道/不同声学环境保留为多原型（相似度 < PROTOTYPE_MERGE_SIM）
  const shifted = Float32Array.from(cleanA, (x, i) => (i % 3 === 0 ? -x * 0.5 : x))
  let protos = mergePrototypes([cleanA], shifted)
  assert.equal(protos.length, 2)
  assert.ok(voiceprintScore(shifted, protos) > 0.99)
  assert.ok(voiceprintScore(cleanA, protos) > 0.99)
  // 序列化往返逐位一致
  const decoded = decodePrototypes(encodePrototypes(protos), cleanA.length)
  assert.equal(decoded.length, 2)
  assert.deepEqual(Array.from(decoded[0]), Array.from(protos[0]))
  assert.deepEqual(Array.from(decoded[1]), Array.from(protos[1]))
  // 超过上限自动合并最接近的一对，不超过 MAX_PROTOTYPES
  for (let k = 0; k < 8; k++) {
    const v = Float32Array.from(cleanA, (x, i) => ((i + k) % 4 === 0 ? -x * 0.3 : x))
    protos = mergePrototypes(protos, v)
  }
  assert.ok(protos.length <= MAX_PROTOTYPES)
  // identifySpeakers 支持多原型命中
  const hits = identifySpeakers([{ key: 1, mean: playedA, n: 4 }], [{ id: 42, vector: cleanA, prototypes: [cleanA, playedA] }])
  assert.equal(hits.get(1), 42)
})

test('时间连续性平滑（D-053）：夹在 A 两句之间的模糊短句不乱跳，清晰异人照常切换；无声纹短段跟近邻', () => {
  const spks = [...new Set(shortTurns.map((x) => x.spk))].sort()
  const A = shortTurns.filter((x) => x.ch === 'clean' && x.spk === spks[0]).slice(0, 5)
  const B = shortTurns.filter((x) => x.ch === 'clean' && x.spk === spks[1]).slice(0, 5)
  const a0 = normalize(A[0].v)
  const b0 = normalize(B[0].v)
  // 造一个几乎居中、略偏向 B（+0.015）的 1.1s 模糊短句，夹在 A 的两句中间（间隔 300ms）
  const ambiguous = Float32Array.from(a0, (_, i) => a0[i] * 0.49 + b0[i] * 0.51)
  const items: ClusterItem[] = [
    ...A.slice(0, 3).map((x, i) => ({ id: i, speaker: 1, v: x.v, durMs: 3000, startMs: i * 3500, endMs: i * 3500 + 3000, locked: false })),
    { id: 50, speaker: 1, v: ambiguous, durMs: 1100, startMs: 10800, endMs: 11900, locked: false },
    ...A.slice(3, 5).map((x, i) => ({ id: 3 + i, speaker: 1, v: x.v, durMs: 3000, startMs: 12200 + i * 3500, endMs: 15200 + i * 3500, locked: false })),
    ...B.map((x, i) => ({ id: 10 + i, speaker: 2, v: x.v, durMs: 3000, startMs: 30000 + i * 3500, endMs: 33000 + i * 3500, locked: false })),
    // 没有声纹的 0.4s 极短句紧跟在 B 后面（原 speaker 标错成 1）
    { id: 99, speaker: 1, v: null, durMs: 400, startMs: 47200, endMs: 47600, locked: false }
  ]
  const r = regroup(items, { expected: 2, create: () => 999 })
  const spA = r.assign.get(0)!
  const spB = r.assign.get(10)!
  assert.notEqual(spA, spB)
  assert.equal(r.assign.get(50), spA, '夹在 A 中间的模糊短句被时间连续性稳住')
  assert.equal(r.assign.get(99), spB, '无声纹极短句跟随紧邻的 B')
})

test('已知声纹先验（D-053）：自动人数模式下，只说了 2 句的熟人有保存声纹时不被吞并', () => {
  const spks = [...new Set(shortTurns.map((x) => x.spk))].sort()
  const A = shortTurns.filter((x) => x.ch === 'clean' && x.spk === spks[1])
  const B = shortTurns.filter((x) => x.ch === 'clean' && x.spk === spks[0])
  const printB = extractVoiceprint(B.slice(2).map((x) => ({ v: x.v, durMs: 3000 })))!
  const set = [...A, ...B.slice(0, 2)]
  const items: ClusterItem[] = set.map((x, i) => ({ id: i, speaker: 1, v: x.v, durMs: x.d * 1000, locked: false }))
  let next = 100
  const blind = regroup(items, { expected: AUTO_SPEAKERS, create: () => next++ })
  assert.equal(new Set(blind.assign.values()).size, 1, '无声纹先验时 2 句不单算一人')
  const guided = regroup(items, { expected: AUTO_SPEAKERS, knownPrints: [{ id: 7, prototypes: [printB] }], create: () => next++ })
  assert.equal(new Set(guided.assign.values()).size, 2, '有已知声纹先验时保住只说了 2 句的熟人')
})

test('静音裁剪与疑似混合段检测（D-053）：抽声纹前裁掉首尾留白；会后检出混入两人的长段', () => {
  // 0.5s 静音 + 1.5s 语音 + 0.5s 静音
  const lead = silence(500)
  const mid = speech(1500)
  const tail = silence(500)
  const pcm = new Int16Array(lead.length + mid.length + tail.length)
  pcm.set(lead, 0)
  pcm.set(mid, lead.length)
  pcm.set(tail, lead.length + mid.length)
  const trimmed = trimSilenceRange(pcm, 10000, 10000 + pcm.length)
  assert.ok(trimmed.start > 10000 + 4000, `裁掉句首静音：${trimmed.start}`)
  assert.ok(trimmed.end < 10000 + pcm.length - 4000, `裁掉句尾静音：${trimmed.end}`)
  assert.ok(trimmed.end - trimmed.start >= SR * 1.4, '保留完整人声')

  // 疑似混合段检测
  const spks = [...new Set(shortTurns.map((x) => x.spk))].sort()
  const aVec = normalize(shortTurns.find((x) => x.ch === 'clean' && x.spk === spks[0])!.v)
  const bVec = normalize(shortTurns.find((x) => x.ch === 'clean' && x.spk === spks[1])!.v)
  const mixed = normalize(Float32Array.from(aVec, (_, i) => aVec[i] + bVec[i]))
  const means = new Map<number, Float32Array>([
    [1, aVec],
    [2, bVec]
  ])
  const bad = findSuspiciousMixed(
    [
      { id: 1, speaker: 1, v: aVec, durMs: 5000, locked: false }, // 纯净段：不选
      { id: 2, speaker: 1, v: mixed, durMs: 5000, locked: false }, // 混人长段：选中
      { id: 3, speaker: 1, v: mixed, durMs: 2000, locked: false }, // 太短：不选
      { id: 4, speaker: 1, v: mixed, durMs: 5000, locked: true } // 手动锁定：不选
    ],
    means
  )
  assert.deepEqual(bad, [2])

  // 远场单人长句（own 偏低约 0.50，但与次优说话人相差很远）：不是混合段，不触发无谓重切
  const orthogonal = new Float32Array(aVec.length)
  orthogonal[0] = 1
  const farFieldSingle = normalize(Float32Array.from(aVec, (x, i) => x * 0.5 + (i === 1 ? 0.85 : 0)))
  const farMeans = new Map<number, Float32Array>([
    [1, aVec],
    [2, Float32Array.from(aVec, (x) => -x)]
  ])
  assert.deepEqual(findSuspiciousMixed([{ id: 9, speaker: 1, v: farFieldSingle, durMs: 6000, locked: false }], farMeans), [])
  void orthogonal
})

test('静音裁剪抗瞬态爆音（D-053）：句尾敲击/拍桌高能量尖峰不会把整句正常人声当成静音裁掉', () => {
  // 0.3s 静音 + 2.2s 正常人声（振幅 800，RMS 约 565）+ 0.06s 拍桌爆音（振幅 24000，RMS 约 17000）+ 0.3s 静音
  const lead = silence(300)
  const voice = Int16Array.from({ length: Math.round(2.2 * SR) }, (_, i) => Math.round(800 * Math.sin((2 * Math.PI * 220 * i) / SR)))
  const bang = Int16Array.from({ length: Math.round(0.06 * SR) }, (_, i) => Math.round(24000 * Math.sin((2 * Math.PI * 110 * i) / SR)))
  const tail = silence(300)
  const pcm = new Int16Array(lead.length + voice.length + bang.length + tail.length)
  pcm.set(lead, 0)
  pcm.set(voice, lead.length)
  pcm.set(bang, lead.length + voice.length)
  pcm.set(tail, lead.length + voice.length + bang.length)
  const trimmed = trimSilenceRange(pcm, 0, pcm.length)
  assert.ok(trimmed.start <= lead.length + SR * 0.05, `人声起点未被爆音吞掉：${trimmed.start}`)
  assert.ok(trimmed.end - trimmed.start >= SR * 2.0, `完整保留 2s 以上人声：${(trimmed.end - trimmed.start) / SR}s`)
})

test('纯净声纹抗长句污染与多原型门控（D-053）：3 句短句混入 1 句异人长句仍能剔除异人；单句短样本不膨胀独立噪声原型', () => {
  const spks = [...new Set(shortTurns.map((x) => x.spk))].sort()
  const A = shortTurns.filter((x) => x.ch === 'clean' && x.spk === spks[0])
  const B = shortTurns.filter((x) => x.ch === 'clean' && x.spk === spks[1])
  const refA = extractVoiceprint(A.slice(0, 5).map((x) => ({ v: x.v, durMs: 3000 })))!
  // 本人 3 句 1.1s 短句 + 异人 1 句 6.0s 长句（权重最大）
  const mixed = [
    ...A.slice(0, 3).map((x) => ({ v: x.v, durMs: 1100 })),
    { v: B[0].v, durMs: 6000 }
  ]
  const cleaned = extractVoiceprint(mixed)!
  assert.ok(printScore(cleaned, refA) > 0.7, `保持为本人声纹：${printScore(cleaned, refA)}`)
  assert.ok(printScore(cleaned, normalize(B[0].v)) < 0.45, `异人长句已被剔除：${printScore(cleaned, normalize(B[0].v))}`)

  // 同信道跨场次（相似度约 0.78）融合为 1 个原型；仅 1 句短样本不会向已有声纹追加独立噪声原型
  const sameChannelNext = extractVoiceprint(A.slice(3, 7).map((x) => ({ v: x.v, durMs: 3000 })))!
  assert.equal(mergePrototypes([refA], sameChannelNext).length, 1, '同信道跨会议融合更新')
  const singleNoisy = normalize(B[1].v)
  assert.equal(mergePrototypes([refA], singleNoisy, MAX_PROTOTYPES, 1).length, 1, '单句低样本不新增独立原型')
})

test('改名声纹防串扰（D-053）：纠正自动误认名字时不篡改原主人声纹；确认同名时正常更新', () => {
  const prints = [
    { id: 5, name: '张三' },
    { id: 8, name: '李四' }
  ]
  // 自动认成「张三」（id=5），用户纠正为「王五」→ 绝不能命中 id=5，应新建（null）
  assert.equal(resolveVoiceprintTarget({ name: '张三', voiceprint_id: 5, auto_named: 1 }, '王五', prints), null)
  // 自动认成「张三」（id=5），用户纠正为已有的「李四」→ 命中「李四」（id=8），不动「张三」
  assert.equal(resolveVoiceprintTarget({ name: '张三', voiceprint_id: 5, auto_named: 1 }, '李四', prints)?.id, 8)
  // 自动认成「张三」（id=5），用户点击确认就是「张三」→ 命中 id=5
  assert.equal(resolveVoiceprintTarget({ name: '张三', voiceprint_id: 5, auto_named: 1 }, '张三', prints)?.id, 5)
  // 手动标过「张三」（id=5），后发现标错人改为「王五」→ 不篡改库里的「张三」，按新名字新建
  assert.equal(resolveVoiceprintTarget({ name: '张三', voiceprint_id: 5, auto_named: 0 }, '王五', prints), null)
})

test('会后重切防丢字与同人子段合并（D-053 / D-008）：相邻同人合并、无换人不拆、子段丢字或空文本拒绝替换', () => {
  const v1 = new Float32Array([1, 0, 0])
  const v2 = new Float32Array([0, 1, 0])
  // 滑窗切成两段但重算声纹后都归属 sp=1：合并后只剩 1 段，不拆句、不调 ASR
  const sameSp = mergeAssignedParts([
    { speakerId: 1, startSample: 0, endSample: 24000, embedding: v1 },
    { speakerId: 1, startSample: 24000, endSample: 56000, embedding: v1 }
  ])
  assert.equal(sameSp.length, 1)
  assert.deepEqual([sameSp[0].startSample, sameSp[0].endSample], [0, 56000])

  // [sp1, sp1, sp2] → 合并前两段为 [sp1, sp2]
  const twoSp = mergeAssignedParts([
    { speakerId: 1, startSample: 0, endSample: 20000, embedding: v1 },
    { speakerId: 1, startSample: 20000, endSample: 40000, embedding: v1 },
    { speakerId: 2, startSample: 40000, endSample: 64000, embedding: v2 }
  ])
  assert.equal(twoSp.length, 2)
  assert.deepEqual(twoSp.map((p) => [p.speakerId, p.startSample, p.endSample]), [
    [1, 0, 40000],
    [2, 40000, 64000]
  ])

  // 子段识别完整：允许替换；任一子段为空或总有效字数大幅缩水：拒绝替换保住原段（D-008）
  assert.equal(canReplaceResplit('我们今天先把接口联调完，明天我来负责回归测试。', ['我们今天先把接口联调完。', '明天我来负责回归测试。']), true)
  assert.equal(canReplaceResplit('我们今天先把接口联调完，明天我来负责回归测试。', ['', '明天我来负责回归测试。']), false)
  assert.equal(canReplaceResplit('我们今天先把接口联调完，明天我来负责回归测试。', ['好', '测试']), false)
})

test('带时间线的真人短句回归与长会议已知声纹保护（D-053）：开启时间平滑后 1～4 人自动人数仍全对；长会议 3 句熟人不吞并', () => {
  const spks = [...new Set(shortTurns.map((x) => x.spk))].sort()
  const combos: string[][] = []
  const pick = (start: number, cur: string[], k: number) => {
    if (cur.length === k) return combos.push([...cur])
    for (let i = start; i < spks.length; i++) pick(i + 1, [...cur, spks[i]], k)
  }
  for (const k of [1, 2, 3, 4]) pick(0, [], k)
  for (const ch of ['clean', 'played']) {
    for (const combo of combos) {
      const set = shortTurns.filter((x) => x.ch === ch && combo.includes(x.spk))
      let cursor = 0
      const items: ClusterItem[] = set.map((x, i) => {
        const durMs = Math.round(x.d * 1000)
        const startMs = cursor
        const endMs = cursor + durMs
        cursor = endMs + 400
        return { id: i, speaker: 1, v: x.v, durMs, startMs, endMs, locked: false }
      })
      let next = 1000
      const r = regroup(items, { expected: AUTO_SPEAKERS, create: () => next++ })
      const labels = set.map((_, i) => r.assign.get(i)!)
      assert.equal(new Set(labels).size, combo.length, `${ch}（带时间线）${combo.join('+')}：判成 ${new Set(labels).size} 人`)
      assert.ok(accuracy(set.map((x) => combo.indexOf(x.spk)), labels) / set.length >= 0.9, `${ch}（带时间线）${combo.join('+')}：归属准确率不到 90%`)
    }
  }

  // 长会议（主讲 70 句，熟人只说 3 句 < 5%）：有已知声纹先验时不被 MINOR_SHARE 吞并
  const rawA = shortTurns.filter((x) => x.ch === 'clean' && x.spk === spks[1])
  const manyA = Array.from({ length: 70 }, (_, i) => rawA[i % rawA.length])
  const rawB = shortTurns.filter((x) => x.ch === 'clean' && x.spk === spks[0])
  const printB = extractVoiceprint(rawB.slice(3).map((x) => ({ v: x.v, durMs: 3000 })))!
  const longSet = [...manyA, ...rawB.slice(0, 3)]
  let next = 200
  const rLong = regroup(
    longSet.map((x, i) => ({ id: i, speaker: 1, v: x.v, durMs: x.d * 1000, locked: false })),
    { expected: AUTO_SPEAKERS, knownPrints: [{ id: 9, prototypes: [printB] }], create: () => next++ }
  )
  assert.equal(new Set(rLong.assign.values()).size, 2, '长会议里说了 3 句的已知声纹熟人不被吞并')
})
