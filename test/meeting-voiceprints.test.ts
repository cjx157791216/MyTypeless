// 声纹多原型存储与会后重切原子替换（D-053）：用 node:sqlite 内存库测老库增量迁移、多原型读写与 replaceSegment。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import type { SqlConn } from '../src/main/meeting/store.ts'
import {
  addSegment,
  addSpeaker,
  createMeeting,
  ensureFolderSchema,
  ensureVoiceprintSchema,
  initMeetingStore,
  listSegments,
  replaceSegment,
  saveVoiceprint,
  segmentEmbeddings,
  voiceprintVectors
} from '../src/main/meeting/store.ts'
import { EMBED_MODEL } from '../src/main/meeting/cluster.ts'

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

function setupLegacyDb(): SqlConn {
  const raw = new DatabaseSync(':memory:')
  raw.exec(`
    CREATE TABLE meetings (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      ended_at INTEGER,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      expected_speakers INTEGER,
      minutes TEXT,
      minutes_error TEXT,
      audio_path TEXT,
      embed_model TEXT,
      source TEXT NOT NULL DEFAULT 'mic',
      app_audio_path TEXT,
      app_name TEXT,
      expected_remote INTEGER,
      saved_audio_path TEXT,
      diagrams TEXT
    );
    CREATE TABLE meeting_speakers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      meeting_id TEXT NOT NULL,
      label INTEGER NOT NULL,
      name TEXT,
      voiceprint_id INTEGER,
      centroid BLOB,
      track INTEGER NOT NULL DEFAULT 0,
      auto_named INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE meeting_segments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      meeting_id TEXT NOT NULL,
      speaker_id INTEGER,
      start_sample INTEGER NOT NULL,
      end_sample INTEGER NOT NULL,
      text TEXT NOT NULL,
      embedding BLOB,
      locked INTEGER NOT NULL DEFAULT 0,
      track INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE voiceprints (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      vector BLOB NOT NULL,
      samples INTEGER NOT NULL DEFAULT 0,
      model TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `)
  const conn = adapt(raw)
  ensureFolderSchema(conn)
  return conn
}

test('声纹多原型迁移与读写（D-053）：老库 NULL 回退单向量，保存与更新多原型往返一致，迁移幂等', () => {
  const conn = setupLegacyDb()
  const oldVec = new Float32Array([0.1, 0.2, 0.3, 0.4])
  conn
    .prepare(`INSERT INTO voiceprints (name, vector, samples, model, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`)
    .run('老同事', Buffer.from(oldVec.buffer), 10, EMBED_MODEL, 1, 1)

  ensureVoiceprintSchema(conn)
  ensureVoiceprintSchema(conn) // 幂等
  initMeetingStore(conn)

  const legacy = voiceprintVectors()
  assert.equal(legacy.length, 1)
  assert.equal(legacy[0].prototypes.length, 1)
  assert.deepEqual(Array.from(legacy[0].prototypes[0]), Array.from(oldVec))

  const v1 = new Float32Array([0.5, 0.5, 0.5, 0.5])
  const v2 = new Float32Array([-0.5, 0.5, -0.5, 0.5])
  const id = saveVoiceprint({ name: '张三', vector: v1, prototypes: [v1, v2], samples: 12 })
  const all = voiceprintVectors()
  const saved = all.find((p) => p.id === id)!
  assert.equal(saved.prototypes.length, 2)
  assert.deepEqual(Array.from(saved.prototypes[0]), Array.from(v1))
  assert.deepEqual(Array.from(saved.prototypes[1]), Array.from(v2))
})

test('会后混合段原子替换（D-053）：replaceSegment 删除旧段并写入新子段与各自声纹', () => {
  const conn = setupLegacyDb()
  ensureVoiceprintSchema(conn)
  initMeetingStore(conn)
  const mid = createMeeting({ title: '测试', startedAt: 1000, expectedSpeakers: 2, audioPath: null })
  const sp1 = addSpeaker(mid, 0)
  const sp2 = addSpeaker(mid, 0)
  const mixedId = addSegment(mid, { speakerId: sp1, startSample: 0, endSample: 80000, text: '两人连着说的话', embedding: new Float32Array([0.1, 0.2]) })
  const e1 = new Float32Array([1, 0])
  const e2 = new Float32Array([0, 1])
  const inserted = replaceSegment(mid, mixedId, [
    { speakerId: sp1, startSample: 0, endSample: 40000, text: '第一人说', embedding: e1, track: 0 },
    { speakerId: sp2, startSample: 40000, endSample: 80000, text: '第二人接话', embedding: e2, track: 0 }
  ])
  assert.equal(inserted.length, 2)
  const segs = listSegments(mid)
  assert.equal(segs.length, 2)
  assert.deepEqual(
    segs.map((s) => [s.speakerId, s.text, s.startSample, s.endSample]),
    [
      [sp1, '第一人说', 0, 40000],
      [sp2, '第二人接话', 40000, 80000]
    ]
  )
  const emb = segmentEmbeddings(mid)
  assert.equal(emb.has(mixedId), false)
  assert.deepEqual(Array.from(emb.get(inserted[0].id)!), [1, 0])
  assert.deepEqual(Array.from(emb.get(inserted[1].id)!), [0, 1])
})
