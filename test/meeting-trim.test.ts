// 会议转写删减（D-054）：store 层（node:sqlite 内存库）测单句/批量删除、说话人自动清理、跨会议隔离、状态守卫与声纹无残留；
// 另测转写多选区间的纯逻辑（单句切换、Shift 连续区间、整段勾选、实时刷新裁剪）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import type { SqlConn } from '../src/main/meeting/store.ts'
import {
  addSegment,
  addSpeaker,
  createMeeting,
  deleteSegments,
  ensureFolderSchema,
  ensureVoiceprintSchema,
  getMeetingDetail,
  initMeetingStore,
  listSegments,
  listSpeakers,
  listVoiceprints,
  saveVoiceprint,
  segmentEmbeddings,
  trashMeeting,
  updateMeeting,
  updateSpeaker
} from '../src/main/meeting/store.ts'
import { buildTranscript } from '../src/main/meeting/minutes.ts'
import {
  createTrimSelection,
  pruneTrimSelection,
  toggleSegmentSelection,
  toggleTurnSelection
} from '../src/shared/transcript-selection.ts'

function adapt(d: DatabaseSync): SqlConn {
  return {
    exec: (sql) => d.exec(sql),
    prepare: (sql) => {
      const s = d.prepare(sql)
      return {
        run: (...p) => s.run(...p) as { changes: number | bigint; lastInsertRowid: number | bigint },
        get: (...p) => s.get(...p),
        all: (...p) => s.all(...p)
      }
    },
    transaction: (fn) => () => {
      d.exec('BEGIN')
      try {
        const r = fn()
        d.exec('COMMIT')
        return r
      } catch (e) {
        d.exec('ROLLBACK')
        throw e
      }
    }
  }
}

function setup(): DatabaseSync {
  const d = new DatabaseSync(':memory:')
  d.exec(`
    CREATE TABLE meetings (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER,
      duration_ms INTEGER DEFAULT 0, status TEXT NOT NULL, expected_speakers INTEGER,
      minutes TEXT, minutes_error TEXT, audio_path TEXT, embed_model TEXT,
      source TEXT NOT NULL DEFAULT 'mic', app_audio_path TEXT, app_name TEXT,
      expected_remote INTEGER, saved_audio_path TEXT, diagrams TEXT
    );
    CREATE TABLE meeting_speakers (
      id INTEGER PRIMARY KEY AUTOINCREMENT, meeting_id TEXT, label INTEGER, name TEXT,
      voiceprint_id INTEGER, centroid BLOB, track INTEGER NOT NULL DEFAULT 0, auto_named INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE meeting_segments (
      id INTEGER PRIMARY KEY AUTOINCREMENT, meeting_id TEXT, speaker_id INTEGER, start_sample INTEGER,
      end_sample INTEGER, text TEXT, locked INTEGER DEFAULT 0, embedding BLOB, track INTEGER DEFAULT 0
    );
    CREATE TABLE voiceprints (
      id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, vector BLOB, samples INTEGER,
      created_at INTEGER, updated_at INTEGER, model TEXT
    );
  `)
  const conn = adapt(d)
  ensureFolderSchema(conn)
  ensureVoiceprintSchema(conn)
  initMeetingStore(conn)
  return d
}

test('单句与批量删除：彻底移除句子与逐句声纹、自动清理无发言说话人，保留其余说话人编号与保存的录音/声纹库', () => {
  setup()
  const id = createMeeting({ title: '周会', startedAt: 1700000000000, expectedSpeakers: 2, audioPath: null })
  updateMeeting(id, { status: 'done', durationMs: 120_000, savedAudioPath: '/Users/x/周会.wav' })
  const vpId = saveVoiceprint({ name: '张三', vector: new Float32Array([1, 0, 0, 0]), samples: 5 })
  const sp1 = addSpeaker(id, 0, '张三', vpId)
  const sp2 = addSpeaker(id, 0, null, null) // 电话里录到的无关人

  const s1 = addSegment(id, { speakerId: sp1, startSample: 0, endSample: 16000, text: '先同步本周进度。', embedding: new Float32Array([1, 0, 0, 0]) })
  const s2 = addSegment(id, { speakerId: sp2, startSample: 32000, endSample: 64000, text: '喂，快递放门口就行。', embedding: new Float32Array([0, 1, 0, 0]) })
  const s3 = addSegment(id, { speakerId: sp2, startSample: 64000, endSample: 96000, text: '好嘞谢谢啊。', embedding: new Float32Array([0, 1, 0, 0]) })
  const s4 = addSegment(id, { speakerId: sp1, startSample: 128000, endSample: 160000, text: '继续说下周计划。', embedding: new Float32Array([1, 0, 0, 0]) })

  // 批量删掉电话两句（含重复 ID）
  const deleted = deleteSegments(id, [s2, s3, s2])
  assert.equal(deleted, 2)

  // 剩余句子与逐句声纹不含已删项
  const segs = listSegments(id)
  assert.deepEqual(segs.map((s) => s.id), [s1, s4])
  const embs = segmentEmbeddings(id)
  assert.equal(embs.has(s2), false)
  assert.equal(embs.has(s3), false)
  assert.equal(embs.has(s1), true)
  assert.equal(embs.has(s4), true)

  // sp2 无发言已被清理；sp1 保持原名、声纹关联与计数
  const speakers = listSpeakers(id)
  assert.equal(speakers.length, 1)
  assert.equal(speakers[0].id, sp1)
  assert.equal(speakers[0].label, 1)
  const detail = getMeetingDetail(id)!
  assert.equal(detail.speakerList.length, 1)
  assert.equal(detail.speakerList[0].segmentCount, 2)
  assert.equal(detail.savedAudioPath, '/Users/x/周会.wav') // 用户另存的 WAV 不动
  assert.equal(listVoiceprints().length, 1) // 声纹库不动

  // 导出/纪要所用的转写稿不包含被删内容
  const names = new Map(detail.speakerList.map((s) => [s.id, s.displayName]))
  const lines = buildTranscript(detail.segments.map((s) => ({ startMs: s.startMs, speaker: (s.speakerId !== null && names.get(s.speakerId)) || '未区分', text: s.text })))
  assert.equal(lines.length, 1)
  assert.ok(!lines[0].includes('快递'))
  assert.ok(lines[0].includes('先同步本周进度。') && lines[0].includes('继续说下周计划。'))
})

test('保持其余说话人原有编号不跳变：删光说话人 1 后，说话人 2 维持原 label', () => {
  setup()
  const id = createMeeting({ title: '测试', startedAt: 1, expectedSpeakers: 2, audioPath: null })
  updateMeeting(id, { status: 'done' })
  const sp1 = addSpeaker(id, 0)
  const sp2 = addSpeaker(id, 0)
  const s1 = addSegment(id, { speakerId: sp1, startSample: 0, endSample: 16000, text: '无关内容' })
  addSegment(id, { speakerId: sp2, startSample: 16000, endSample: 32000, text: '正文' })
  assert.equal(deleteSegments(id, [s1]), 1)
  const sp = listSpeakers(id)
  assert.equal(sp.length, 1)
  assert.equal(sp[0].id, sp2)
  assert.equal(sp[0].label, 2)
})

test('跨会议隔离与状态守卫：不可删其他会议句子；进行中/暂停/已完成可删，整理中/中断/回收站拒绝', () => {
  setup()
  const mA = createMeeting({ title: 'A', startedAt: 1, expectedSpeakers: 1, audioPath: null }) // recording
  const mB = createMeeting({ title: 'B', startedAt: 2, expectedSpeakers: 1, audioPath: null })
  const spA = addSpeaker(mA)
  const spB = addSpeaker(mB)
  const segA1 = addSegment(mA, { speakerId: spA, startSample: 0, endSample: 16000, text: 'A1' })
  const segA2 = addSegment(mA, { speakerId: spA, startSample: 16000, endSample: 32000, text: 'A2' })
  const segB1 = addSegment(mB, { speakerId: spB, startSample: 0, endSample: 16000, text: 'B1' })

  // 跨会议 ID 隔离：给 mA 传 segB1 不应删掉 mB
  assert.equal(deleteSegments(mA, [segB1]), 0)
  assert.equal(listSegments(mB).length, 1)

  // recording 状态允许删
  assert.equal(deleteSegments(mA, [segA1]), 1)
  assert.equal(listSegments(mA).length, 1)

  // paused 状态允许删
  updateMeeting(mA, { status: 'paused' })
  assert.equal(deleteSegments(mA, [segA2]), 1)
  assert.equal(listSegments(mA).length, 0)
  assert.equal(listSpeakers(mA).length, 0) // 删光全部句子后，会议本身保留、说话人清空
  assert.ok(getMeetingDetail(mA))

  // processing / interrupted / 回收站 均拒绝
  updateMeeting(mB, { status: 'processing' })
  assert.equal(deleteSegments(mB, [segB1]), 0)
  updateMeeting(mB, { status: 'interrupted' })
  assert.equal(deleteSegments(mB, [segB1]), 0)
  updateMeeting(mB, { status: 'done' })
  trashMeeting(mB)
  assert.equal(deleteSegments(mB, [segB1]), 0)
  assert.equal(listSegments(mB).length, 1)

  // 空数组 / 非法 ID / 不存在会议返回 0
  assert.equal(deleteSegments(mA, []), 0)
  assert.equal(deleteSegments(mA, [-1, 0, 1.5]), 0)
  assert.equal(deleteSegments('missing-id', [segB1]), 0)
})

test('大批量删除超过 SQLite 参数分片上限（> 500 句）也能原子删干净', () => {
  setup()
  const id = createMeeting({ title: '长会', startedAt: 1, expectedSpeakers: 1, audioPath: null })
  updateMeeting(id, { status: 'done' })
  const sp = addSpeaker(id)
  updateSpeaker(sp, { name: '主讲人' })
  const ids: number[] = []
  for (let i = 0; i < 620; i++) {
    ids.push(addSegment(id, { speakerId: sp, startSample: i * 16000, endSample: (i + 1) * 16000, text: `第 ${i} 句` }))
  }
  const toDelete = ids.slice(10, 560) // 550 句
  assert.equal(deleteSegments(id, toDelete), 550)
  assert.equal(listSegments(id).length, 70)
})

test('批量多选纯逻辑：单句切换、Shift 正反向连选/取消、整段勾选与实时刷新裁剪', () => {
  const ordered = [10, 20, 30, 40, 50, 60]
  let st = createTrimSelection()

  // 单击 20 → 选中，锚点 20（add）
  st = toggleSegmentSelection(ordered, st, 20, false)
  assert.deepEqual([...st.selected], [20])
  assert.equal(st.anchorId, 20)
  assert.equal(st.anchorAction, 'add')

  // Shift+单击 50 → 连续选中 20..50
  st = toggleSegmentSelection(ordered, st, 50, true)
  assert.deepEqual([...st.selected].sort((a, b) => a - b), [20, 30, 40, 50])

  // 单击 40（已选）→ 取消选中 40，锚点 40（remove）
  st = toggleSegmentSelection(ordered, st, 40, false)
  assert.deepEqual([...st.selected].sort((a, b) => a - b), [20, 30, 50])
  assert.equal(st.anchorId, 40)
  assert.equal(st.anchorAction, 'remove')

  // Shift+单击 20（反向）→ 跟随 remove 取消 20..40
  st = toggleSegmentSelection(ordered, st, 20, true)
  assert.deepEqual([...st.selected], [50])

  // 整段勾选 [10, 20, 30]：目前全未选 → 全部选中
  st = toggleTurnSelection(ordered, st, [10, 20, 30], false)
  assert.deepEqual([...st.selected].sort((a, b) => a - b), [10, 20, 30, 50])

  // 再次勾选同一整段 [10, 20, 30]：已全选 → 全部取消
  st = toggleTurnSelection(ordered, st, [10, 20, 30], false)
  assert.deepEqual([...st.selected], [50])

  // Shift+勾选整段 [10, 20]（锚点 10/add）：先点 50 选中，再 Shift 勾整段 [10, 20] → 覆盖 10..50
  st = createTrimSelection()
  st = toggleSegmentSelection(ordered, st, 50, false)
  st = toggleTurnSelection(ordered, st, [10, 20], true)
  assert.deepEqual([...st.selected].sort((a, b) => a - b), [10, 20, 30, 40, 50])

  // 实时刷新裁剪：20、50 已被删，只保留仍存在的
  st = pruneTrimSelection(st, [10, 30, 40, 60])
  assert.deepEqual([...st.selected].sort((a, b) => a - b), [10, 30, 40])
  assert.equal(st.anchorId, 10)
})
