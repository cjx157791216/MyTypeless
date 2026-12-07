import { app, powerMonitor } from 'electron'
import { closeSync, existsSync, ftruncateSync, mkdirSync, openSync, readSync, statSync, unlinkSync, writeSync } from 'fs'
import { basename, extname, join } from 'path'
import type { MeetingLive, MeetingSource, MeetingStartOptions, MeetingTrack } from '../../shared/types'
import { markSpeakerNames } from '../../shared/speaker-mentions'
import { getKey, hasKey, loadSettings, saveSettings } from '../config'
import { listWords } from '../history'
import { SAMPLE_RATE } from '../live'
import { LlmPolisher, isLocalEndpoint } from '../polish'
import { createAsrProvider, type AsrProvider } from '../providers/asr'
import { isHallucination } from '../text'
import { pcm16ToWav } from '../wav'
import { builtinReady, createBuiltinAsr, prewarmBuiltin } from '../whisper'
import {
  AUTO_SPEAKERS,
  MIN_EMBED_MS,
  OnlineClusterer,
  PRINT_KEEP,
  PRINT_MATCH,
  PRINT_MIN_SEGMENTS,
  WINDOW_HOP_MS,
  WINDOW_MIN_PART_MS,
  WINDOW_MS,
  blendVoiceprint,
  canReplaceResplit,
  dot,
  extractVoiceprint,
  findSuspiciousMixed,
  identifySpeakers,
  mergeAdjacentParts,
  mergeAssignedParts,
  mergePrototypes,
  normalize,
  regroup,
  resolveVoiceprintTarget,
  splitByWindows,
  voiceprintScore,
  type AssignedPart,
  type ClusterItem,
  type VoicedPart
} from './cluster'
import { AppAudioCapture, appAudioSupported, appAudioUnsupportedHint, prepareAppAudio, type AppAudioEvent } from './app-audio'
import { denoiser, diarizer, speakerModel } from './diarizer'
import { ECHO_AHEAD_FRAMES, ECHO_LEAD_FRAMES, removeEcho } from './echo'
import { normalizeLoudness } from './enhance'
import { convertAudio, readAudioInfo } from './import-audio'
import { parseRecordingFileName, recordingFileName, saveRecording, uniquePath } from './recording'
import { LOCAL_CHUNK_CHARS, buildTranscript, cleanMinutesBody, generateDiagrams, generateMinutesBody, minutesHeader } from './minutes'
import {
  MEETING_VAD,
  denoiseLagging,
  overloaded,
  MEETING_VAD_DENOISED,
  UtteranceSegmenter,
  alignPad,
  planFeed,
  samplesToMs,
  snapCuts,
  splitByTurns,
  trimSilenceRange,
  turnsInUtterance,
  type Part,
  type Utterance
} from './segmenter'
import * as store from './store'

/**
 * 会议编排（D-015、D-016）：
 * 录音（浮动条采集）→ 写入临时文件 + 边录边降噪（D-024）→ 按停顿分句 → 每句：本地识别（降噪后的声音，音量归一；串行，与听写共用引擎）
 * + 声纹（原始录音，mt-diarize，串行）
 * → 在线归类说话人 → 定稿即落库 → 结束时整场重新归类 → LLM 生成纪要 → 删除临时录音。
 * 识别与声纹各自同一时刻只有一个请求；声纹进程低优先级，不影响其他工作。
 * 线上会议（D-033）：声音来源可选只用麦克风 / 麦克风 + 会议软件的声音 / 只用会议软件的声音。每一路（Track）各自写临时录音、
 * 分句、区分说话人（各有人数），两路对齐到同一条时间线（alignPad）；麦克风那一路先去掉外放的回声（removeEcho）再识别。
 */

const MAX_MEETING_MS = 4 * 3600_000
const WARN_BEFORE_MS = 5 * 60_000
const NOTICE_TTL_MS = 6000
/** 短于此的句子不做句内换人检测（容不下两个各 1 秒以上的发言） */
const MIN_SPLIT_MS = 2000
const DENOISE_BATCH = SAMPLE_RATE / 2 // 每攒够 0.5 秒送去降噪一次
const KNOWN_MIN_SEGMENTS = 2 // 每人至少说过这么多句，才按窗口与各人比较找换人位置
/** 会议进行中整体重新区分说话人的间隔 */
const REGROUP_EVERY_MS = 20_000
const MAX_SPEAKERS = 10 // 参会人数选项的上限（与主窗口的选择框一致）
/** 句内换人检测带上的参考录音长度（8 秒：真人录音实测与 10、15 秒结果相同，更省 CPU） */
const TURN_CONTEXT_SAMPLES = SAMPLE_RATE * 8
const ECHO_LEAD = ECHO_LEAD_FRAMES * (SAMPLE_RATE / 50)
const ECHO_AHEAD = ECHO_AHEAD_FRAMES * (SAMPLE_RATE / 50)

/** 会议录音的一路（D-033）：麦克风（现场，track 0）或应用声音（线上，track 1） */
interface Track {
  track: MeetingTrack
  audioPath: string
  fd: number
  written: number // 已写入的样本数（= 会议时间线位置）
  segmenter: UtteranceSegmenter
  clusterer: OnlineClusterer
  denoise: boolean // 本路是否边录边降噪（只有麦克风；开会时降噪模型已就绪）
  denoiseStopped?: boolean // 降噪跟不上、会议中途改用原始录音分句（之前分出的句子仍是降噪后的声音）
  dnChain: Promise<void> // 降噪与分句（按录音顺序串行）
  dnSent: number // 已送去降噪的样本数
  segFed: number // 已送入分句的样本数（降噪输出或原始录音）
  expected: number // 这一路的人数：会中最多分出这么多人（D-021）；AUTO_SPEAKERS = 按声音判断（D-042）
  autoCap: number // 自动人数时会中在线归类最多分出的人数：上次整体归类的人数 + 1（新来的人先单独成组，等下次整体归类确认）
  failed: Array<[number, number]> // 识别失败的句子（结束时重试）
  lastSpeaker: number | null
  newSegments: number // 上次整体重新归类之后新增的段数
  capture: AppAudioCapture | null // 应用声音的截取进程（只有 track 1）
}

interface Active {
  id: string
  title: string
  source: MeetingSource
  appName: string
  tracks: Track[]
  prints: Array<{ id: number; name: string; samples: number; vector: Float32Array; prototypes: Float32Array[] }>
  embeddings: Map<number, Float32Array> // 句子 id → 声音特征（只在内存，整理完丢弃）
  asr: AsrProvider
  words: string[]
  asrChain: Promise<void>
  diarChain: Promise<unknown>
  paused: boolean
  elapsedBefore: number // 之前各段的录音时长
  runningSince: number // 本段开始的时间（暂停时为 0）
  warned: boolean
  ticker?: NodeJS.Timeout // 导入录音时没有
  lastRegroupAt: number
  embedOk: number // 声纹计算成功 / 失败次数：一直失败时提示，不再悄悄全部“未区分”
  embedFailed: number
  echoNoticed: boolean // 已提示过外放回声
  pending: number // 已分出、还没识别完的句子数（积压）
  overloadNoticed: boolean // 已提示过电脑忙、降级处理
  autoMic: boolean // 开会时选了只用会议软件的声音：会议软件用麦克风（用户在通话中）时自动录入麦克风（D-045）
  micInUse: boolean // 会议软件此刻在用麦克风
}

export interface MeetingHooks {
  /** 实时状态（浮动条、主窗口） */
  onLive(live: MeetingLive): void
  /** 某场会议内容有变化（主窗口刷新） */
  onChanged(meetingId: string): void
  /** 开/关浮动条的会议采集 */
  setCapture(on: boolean, micDeviceId: string): void
}

type VoiceprintBaseline = { vector: Float32Array; prototypes: Float32Array[]; samples: number }

export class MeetingManager {
  private active: Active | null = null
  private processing: { id: string; stage: string } | null = null
  /** 纪要已完成的请求结果（按会议）：生成失败后重试只补没完成的段；生成成功或删除会议时清掉 */
  private minutesCache = new Map<string, Map<string, string>>()
  /** 未整理完的会议在开场前的声纹快照（voiceprintId → 基线；本场新建为 null），避免会中改名 + 会后整理把同一场重复累加两遍 */
  private printBaselines = new Map<string, Map<number, VoiceprintBaseline | null>>()
  private notice: { text: string; until: number } | null = null
  private hooks: MeetingHooks

  constructor(hooks: MeetingHooks) {
    this.hooks = hooks
    speakerModel.onChange = () => this.emit()
    powerMonitor.on('on-battery', () => {
      if (this.active) this.flash('正在使用电池：长时间会议建议接上电源')
    })
  }

  /** 会议录音中（含暂停）：期间 Fn 听写暂停 */
  isActive(): boolean {
    return !!this.active
  }

  live(): MeetingLive {
    const model = speakerModel.state()
    const base = { speakerModel: model, speakerModelProgress: model === 'downloading' ? speakerModel.progress : undefined }
    const notice = this.notice && this.notice.until > Date.now() ? this.notice.text : undefined
    const a = this.active
    if (a) {
      return {
        ...base,
        state: a.paused ? 'paused' : 'recording',
        meetingId: a.id,
        title: a.title,
        elapsedMs: this.elapsed(a),
        running: !a.paused,
        showPill: loadSettings().showMeetingPill === true, // 会议中胶囊默认隐藏（D-049），设置开启时显示
        notice
      }
    }
    if (this.processing) return { ...base, state: 'processing', meetingId: this.processing.id, stage: this.processing.stage, notice }
    return { ...base, state: 'idle', notice }
  }

  /** 设置里的胶囊显示开关变化后立即重新广播（会议中途开 / 关即时生效，D-049） */
  refreshLive(): void {
    this.emit()
  }

  private starting = false

  async start(opts: MeetingStartOptions = {}): Promise<{ ok: boolean; error?: string; meetingId?: string }> {
    if (this.active || this.starting) return { ok: false, error: '已有会议在进行中' }
    this.starting = true
    try {
      return await this.startNow(opts)
    } finally {
      this.starting = false
    }
  }

  private async startNow(opts: MeetingStartOptions): Promise<{ ok: boolean; error?: string; meetingId?: string }> {
    if (this.processing) return { ok: false, error: '上一场会议还在整理中，请稍候' }
    const settings = loadSettings()
    const source: MeetingSource = opts.source ?? settings.meetingSource ?? 'mic'
    if (source !== 'mic' && !appAudioSupported()) return { ok: false, error: `${appAudioUnsupportedHint()}；可以改为只用麦克风` }
    // 先完成「录制系统音频」授权（允许后系统会重新打开 MyTypeless，不能等到会议中途）
    if (source !== 'mic' && (await prepareAppAudio()) === 'waiting') {
      return { ok: false, error: '请先在系统弹出的对话框里允许 MyTypeless 录制系统音频（允许后 MyTypeless 会自动重新打开），然后再开始会议' }
    }
    const asr = meetingAsr(settings)
    if (typeof asr === 'string') return { ok: false, error: asr }
    const models = speakerModel.ensure() // 首次开会时下载声纹模型；下载完成前的句子之后补做
    // 已有声纹模型、只缺降噪模型（约 0.5MB，D-024）：等一会儿，下好了本场就能边录边降噪
    if (source !== 'app' && speakerModel.ready() && !speakerModel.denoiserReady()) await Promise.race([models, new Promise((r) => setTimeout(r, 5000))])

    const dir = join(app.getPath('userData'), 'meetings')
    mkdirSync(dir, { recursive: true })
    const startedAt = Date.now()
    const title = opts.title?.trim() || defaultTitle(startedAt)
    const expected = speakerCount(opts.expectedSpeakers ?? settings.meetingSpeakers)
    const expectedRemote = speakerCount(opts.expectedRemote ?? settings.meetingRemoteSpeakers)
    const appBundleId = source === 'mic' ? '' : (opts.appBundleId ?? settings.meetingApp ?? '')
    const appName = source === 'mic' ? '' : opts.appName?.trim() || (appBundleId ? appBundleId : '系统声音')
    saveSettings({
      meetingSource: source,
      ...(source !== 'app' ? { meetingSpeakers: expected } : {}),
      ...(source !== 'mic' ? { meetingRemoteSpeakers: expectedRemote, meetingApp: appBundleId } : {})
    })
    const micPath = source !== 'app' ? join(dir, `${startedAt}.pcm`) : null
    const appPath = source !== 'mic' ? join(dir, `${startedAt}-app.pcm`) : null
    const id = store.createMeeting({
      title,
      startedAt,
      expectedSpeakers: source !== 'app' ? expected : null,
      audioPath: micPath,
      source,
      appAudioPath: appPath,
      appName: appName || null,
      expectedRemote: source !== 'mic' ? expectedRemote : null
    })
    const tracks: Track[] = []
    if (micPath) tracks.push(this.newTrack(0, micPath, expected))
    if (appPath) tracks.push(this.newTrack(1, appPath, expectedRemote))
    const initialPrints = store.voiceprintVectors()
    this.printBaselines.set(
      id,
      new Map(initialPrints.map((p) => [p.id, { vector: p.vector, prototypes: p.prototypes, samples: p.samples }]))
    )
    const a: Active = {
      id,
      title,
      source,
      appName,
      tracks,
      prints: initialPrints,
      embeddings: new Map(),
      asr,
      words: listWords().map((w) => w.word),
      asrChain: Promise.resolve(),
      diarChain: Promise.resolve(),
      paused: false,
      elapsedBefore: 0,
      runningSince: Date.now(),
      warned: false,
      ticker: setInterval(() => this.tick(), 1000),
      lastRegroupAt: Date.now(),
      embedOk: 0,
      embedFailed: 0,
      echoNoticed: false,
      pending: 0,
      overloadNoticed: false,
      autoMic: source === 'app',
      micInUse: false
    }
    this.active = a
    this.startCapture(a, appBundleId)
    if (source === 'mixed') this.flash('建议戴耳机：外放时对方的声音会被麦克风再录一遍（重复的部分会自动去掉）', 10_000)
    else if (powerMonitor.isOnBatteryPower()) this.flash('正在使用电池：长时间会议建议接上电源')
    this.emit()
    this.hooks.onChanged(id)
    return { ok: true, meetingId: id }
  }

  private newTrack(track: MeetingTrack, path: string, n: number): Track {
    const denoise = track === 0 && speakerModel.denoiserReady()
    return {
      track,
      audioPath: path,
      fd: openSync(path, 'a'),
      written: 0,
      // 应用声音是会议软件解码后的干净人声，不降噪（流式降噪器只有一个状态，留给麦克风）
      segmenter: new UtteranceSegmenter(denoise ? MEETING_VAD_DENOISED : MEETING_VAD),
      clusterer: new OnlineClusterer(),
      denoise,
      dnChain: Promise.resolve(),
      dnSent: 0,
      segFed: 0,
      expected: n,
      autoCap: 2,
      failed: [],
      lastSpeaker: null,
      newSegments: 0,
      capture: null
    }
  }

  /** 开始 / 继续采集：麦克风经浮动条（自动录入的麦克风只在会议软件用着麦克风时），应用声音经 mt-audiotap */
  private startCapture(a: Active, appBundleId?: string): void {
    if (this.track(a, 0) && (!a.autoMic || a.micInUse)) this.hooks.setCapture(true, loadSettings().micDeviceId ?? '')
    const t = this.track(a, 1)
    if (!t) return
    const bundle = appBundleId ?? (a.source === 'mic' ? '' : loadSettings().meetingApp ?? '')
    t.capture = new AppAudioCapture(bundle, (pcm) => this.pushTrack(a, t, pcm), (e) => this.onAppAudio(a, e))
    t.capture.start()
  }

  private stopCapture(a: Active): void {
    if (this.track(a, 0)) this.hooks.setCapture(false, '')
    const t = this.track(a, 1)
    t?.capture?.stop()
    if (t) t.capture = null
  }

  private onAppAudio(a: Active, e: AppAudioEvent): void {
    if (this.active !== a) return
    const name = a.appName === '系统声音' ? '系统' : `「${a.appName}」`
    if (e.type === 'waiting-permission') this.flash(`请在系统弹出的对话框里允许 MyTypeless 录制系统音频，才能转写${name}里对方的声音`, 30_000)
    else if (e.type === 'ready' && this.notice?.text.includes('录制系统音频')) this.notice = null
    else if (e.type === 'silent')
      this.flash(process.platform === 'darwin' ? `一直没有收到${name}的声音：如果对方在说话，请到 系统设置 → 隐私与安全性 → 录屏与系统录音，在「仅系统录音」里允许 MyTypeless` : `一直没有收到${name}的声音：如果对方在说话，请确认${name}正在播放声音、没有被静音（Windows 截取的是它播放出来的声音）`, 20_000)
    else if (e.type === 'failed') this.flash(`无法截取${name}的声音（${e.error}）${a.source === 'mixed' ? '，本场先只用麦克风' : ''}`, 15_000)
    else if (e.type === 'mic') this.onCallMic(a, e.inUse, name)
    this.emit()
  }

  /**
   * 只用会议软件的声音时，会议软件开始用麦克风 = 用户在通话中、会说话：把麦克风也录进来，作为「现场」一路（D-045）；
   * 会议软件不用麦克风时（挂断、退出通话）停录，再用时继续，中间按真实时间补静音
   */
  private onCallMic(a: Active, inUse: boolean, name: string): void {
    if (!a.autoMic || a.micInUse === inUse) return
    a.micInUse = inUse
    if (a.paused) return // 继续时 startCapture 按 micInUse 决定
    if (!inUse) {
      if (this.track(a, 0)) this.hooks.setCapture(false, '')
      return
    }
    if (!this.track(a, 0)) {
      this.addMicTrack(a)
      this.flash(`检测到${name}正在用麦克风：已同时录下你的麦克风（你说的话记为「现场」）`, 15_000)
    }
    this.hooks.setCapture(true, loadSettings().micDeviceId ?? '')
  }

  /** 会议中途加入麦克风一路（现场默认 1 人：只用会议软件的声音时现场通常只有用户自己，会中会后都能改）；之前的部分是静音 */
  private addMicTrack(a: Active): void {
    const app = this.track(a, 1)
    if (!app) return
    const path = app.audioPath.replace(/-app\.pcm$/, '.pcm')
    const t = this.newTrack(0, path, 1)
    const at = Math.max(app.written, Math.round((this.elapsed(a) / 1000) * SAMPLE_RATE))
    try {
      ftruncateSync(t.fd, at * 2) // 前面补静音（文件空洞，不占磁盘、不逐帧送入分句与降噪）
    } catch (err) {
      console.warn('[meeting] pad mic track failed:', err)
    }
    t.written = t.dnSent = t.segFed = at
    t.segmenter.startAt(at)
    a.tracks.unshift(t)
    a.source = 'mixed'
    store.updateMeeting(a.id, { source: 'mixed', audioPath: path, expectedSpeakers: 1 })
    this.hooks.onChanged(a.id)
  }

  private track(a: Active, track: MeetingTrack): Track | undefined {
    return a.tracks.find((t) => t.track === track)
  }

  /** 浮动条送来的麦克风录音分片 */
  pushAudio(pcm: Int16Array): void {
    const a = this.active
    const t = a && this.track(a, 0)
    if (a && t) this.pushTrack(a, t, pcm)
  }

  /** 某一路的录音分片：写入临时录音 → 降噪（麦克风）/ 直接分句 */
  private pushTrack(a: Active, t: Track, pcm: Int16Array): void {
    if (this.active !== a || a.paused || !pcm.length) return
    // 两路时：按真实时间对齐到同一条时间线（采集晚到、进程重启的缺口补静音）
    if (a.tracks.length > 1) {
      const pad = alignPad(t.written, pcm.length, Math.round((this.elapsed(a) / 1000) * SAMPLE_RATE))
      if (pad > 0) this.writeTrack(t, new Int16Array(pad))
    }
    this.writeTrack(t, pcm)
  }

  private writeTrack(t: Track, pcm: Int16Array): void {
    const a = this.active!
    try {
      writeSync(t.fd, Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength))
    } catch (err) {
      console.warn('[meeting] write audio failed:', err)
    }
    t.written += pcm.length
    if (t.denoise && denoiseLagging(t.written, t.segFed)) this.stopDenoising(a, t)
    if (!t.denoise) {
      if (t.segFed + pcm.length === t.written) {
        for (const u of t.segmenter.push(pcm)) this.onUtterance(a, t, u)
        t.segFed = t.written
      } else {
        // 降噪排队中途停用：接在队尾、从临时录音读原始音频送入分句，保证时间线顺序
        const upTo = t.written
        t.dnChain = t.dnChain.then(() => this.feedSegmenter(a, t, null, upTo))
      }
      return
    }
    if (t.written - t.dnSent >= DENOISE_BATCH) this.sendToDenoiser(a, t)
  }

  /**
   * 降噪（低优先级）跟不上录音：这一路改用原始录音分句（换回原始录音的 VAD 门槛），排队中还没降噪的部分也直接用原始录音。
   * 慢 CPU 上开会时 CPU 被识别与会议软件占满，降噪进程分不到时间，整路分不出句子、实时转写停住，结束后还要补完全部积压
   */
  private stopDenoising(a: Active, t: Track): void {
    t.denoise = false
    t.denoiseStopped = true
    t.segmenter.useVad(MEETING_VAD)
    console.warn('[meeting] denoiser lagging, track', t.track, 'falls back to raw audio')
    this.noticeOverload(a)
  }

  private noticeOverload(a: Active): void {
    if (a.overloadNoticed) return
    a.overloadNoticed = true
    this.flash('电脑较忙：已简化降噪与说话人细分，优先保证实时转写', 10_000)
  }

  /** 把还没送出的录音送去降噪，结果按顺序送入分句（D-024） */
  private sendToDenoiser(a: Active, t: Track): void {
    const start = t.dnSent
    const count = t.written - start
    if (count <= 0) return
    t.dnSent = t.written
    t.dnChain = t.dnChain.then(async () =>
      this.feedSegmenter(a, t, t.denoise ? await denoiser.denoiseFeed(t.audioPath, start, count).catch(() => null) : null, start + count)
    )
  }

  /** 暂停、结束：送出剩余录音、取回降噪器里剩下的部分、结束正在说的一句；返回分出的句子都已交给 onUtterance 的 Promise */
  private drainSegmenter(a: Active): Promise<void> {
    return Promise.all(
      a.tracks.map((t) => {
        if (t.denoise) {
          this.sendToDenoiser(a, t)
          t.dnChain = t.dnChain.then(async () => this.feedSegmenter(a, t, await denoiser.denoiseFlush().catch(() => null), t.dnSent))
        }
        t.dnChain = t.dnChain.then(() => {
          for (const u of t.segmenter.flush()) this.onUtterance(a, t, u)
        })
        return t.dnChain
      })
    ).then(() => undefined)
  }

  /** 降噪输出按录音时间线接入分句；失败或有缺口时用临时文件里的原始录音补上（planFeed） */
  private feedSegmenter(a: Active, t: Track, r: { at: number; pcm: Int16Array } | null, upTo: number): void {
    const push = (pcm: Int16Array) => {
      for (const u of t.segmenter.push(pcm)) this.onUtterance(a, t, u)
      t.segFed += pcm.length
    }
    for (const step of planFeed(t.segFed, r, upTo)) {
      if ('pcm' in step) push(step.pcm)
      else readPcm(t.audioPath, step.raw[0], step.raw[1] - step.raw[0], push)
    }
  }

  pause(): void {
    const a = this.active
    if (!a || a.paused) return
    this.stopCapture(a)
    void this.drainSegmenter(a)
    if (a.autoMic) a.micInUse = false // 暂停期间不知道会议软件是否还在用麦克风：继续时等截取进程重新报告再开
    a.elapsedBefore = this.elapsed(a)
    a.runningSince = 0
    a.paused = true
    store.updateMeeting(a.id, { status: 'paused', durationMs: a.elapsedBefore })
    this.emit()
  }

  resume(): void {
    const a = this.active
    if (!a || !a.paused) return
    a.paused = false
    a.runningSince = Date.now()
    store.updateMeeting(a.id, { status: 'recording' })
    this.startCapture(a)
    this.emit()
  }

  /** 结束会议：停止录音 → 等待识别与声纹完成 → 整理；minutes = false 时只保存记录，不生成纪要 */
  async stop(opts: { minutes?: boolean } = {}): Promise<void> {
    const a = this.active
    if (!a) return
    this.stopCapture(a)
    clearInterval(a.ticker)
    const drained = this.drainSegmenter(a)
    const durationMs = this.elapsed(a)
    this.active = null
    this.processing = { id: a.id, stage: '正在完成转写…' }
    store.updateMeeting(a.id, { status: 'processing', durationMs, endedAt: Date.now() })
    this.emit()
    await drained
    await a.asrChain
    await a.diarChain
    for (const t of a.tracks) {
      try {
        closeSync(t.fd)
      } catch {
        /* noop */
      }
    }
    // 识别失败过的句子再试一次（录音在临时文件里）
    for (const t of a.tracks) for (const [s, e] of t.failed) await this.transcribeRange(a.id, t.track, t.audioPath, s, e, a.asr, a.words, null)
    await this.organize(a.id, a.embeddings, a.prints, opts.minutes !== false)
  }

  /** 整理异常中断的会议：补转写临时录音里还没转写的尾部，然后照常整理 */
  async finish(meetingId: string, opts: { minutes?: boolean } = {}): Promise<{ ok: boolean; error?: string }> {
    if (this.active?.id === meetingId || this.processing) return { ok: false, error: '正在处理其他会议' }
    const row = store.getMeetingRow(meetingId)
    if (!row) return { ok: false, error: '会议不存在' }
    this.processing = { id: meetingId, stage: '正在恢复会议录音…' }
    store.updateMeeting(meetingId, { status: 'processing' })
    this.emit()
    const settings = loadSettings()
    const paths = store.trackPaths(row)
    const appPath = row.source === 'mixed' ? row.app_audio_path : null
    let duration = 0
    for (const [track, path] of paths) {
      if (!path || !existsSync(path)) continue
      try {
        const asr = settings.asr.provider === 'builtin' ? createBuiltinAsr(settings) : createAsrProvider(settings, getKey('asr'))
        const words = listWords().map((w) => w.word)
        const last = store.listSegments(meetingId).filter((s) => s.track === track).reduce((m, s) => Math.max(m, s.endSample), 0)
        const total = Math.floor(statSync(path).size / 2)
        duration = Math.max(duration, total)
        const seg = new UtteranceSegmenter()
        const utterances: Utterance[] = []
        readPcm(path, last, total - last, (chunk) => utterances.push(...seg.push(chunk)))
        utterances.push(...seg.flush())
        for (const u of utterances) {
          // 麦克风那一路同样去掉外放回声
          const parts = track === 0 && appPath && existsSync(appPath) ? echoFree(path, appPath, u.start + last, u.end + last) : [{ start: u.start + last, end: u.end + last }]
          for (const p of parts) await this.transcribeRange(meetingId, track, path, p.start, p.end, asr, words, null)
        }
      } catch (err) {
        console.warn('[meeting] recover tail failed:', err)
      }
    }
    if (duration) store.updateMeeting(meetingId, { durationMs: samplesToMs(duration) }) // 录音时间线即会议时长（暂停不计）
    if (!row.ended_at) store.updateMeeting(meetingId, { endedAt: Date.now() })
    await this.organize(meetingId, new Map(), store.voiceprintVectors(), opts.minutes !== false)
    return { ok: true }
  }

  /**
   * 导入录音（D-046）：把一个 WAV / MP3 转成临时录音，按开会时同样的流程（降噪分句、句内换人、声纹、识别、定期重新区分说话人）处理，
   * 再照常整理。整段录音按一路处理（麦克风 + 会议软件时保存的录音已混成一路）；原文件不动、不复制，记作这场会议保存的录音。
   * 读完文件头、建好会议就返回，转写在后台进行（主窗口按整理中显示进度）
   */
  async importRecording(file: string, opts: { expectedSpeakers?: number | null; minutes?: boolean } = {}): Promise<{ ok: boolean; error?: string; meetingId?: string }> {
    if (this.active || this.starting) return { ok: false, error: '会议进行中，结束后再导入录音' }
    if (this.processing) return { ok: false, error: '正在整理其他会议，请稍候' }
    const settings = loadSettings()
    const asr = meetingAsr(settings)
    if (typeof asr === 'string') return { ok: false, error: asr }
    let durationMs: number
    try {
      durationMs = (await readAudioInfo(file)).durationMs
    } catch (err) {
      return { ok: false, error: (err as Error).message || '无法读取这个文件' }
    }
    if (durationMs < 1000) return { ok: false, error: '录音太短，没有可转写的内容' }
    if (this.active || this.processing) return { ok: false, error: '正在处理其他会议，请稍候' }
    // MyTypeless 保存的录音（「2026-10-27 1108 周会.wav」）还原开始时间与主题；其他文件按修改时间倒推开始时间、文件名作主题
    const named = parseRecordingFileName(basename(file))
    const startedAt = named?.startedAt ?? Math.round(statSync(file).mtimeMs - durationMs)
    const title = named ? (named.title ?? defaultTitle(startedAt)) : basename(file, extname(file)).trim() || defaultTitle(startedAt)
    const dir = join(app.getPath('userData'), 'meetings')
    mkdirSync(dir, { recursive: true })
    const path = join(dir, `${Date.now()}-import.pcm`)
    const expected = speakerCount(opts.expectedSpeakers)
    const id = store.createMeeting({ title, startedAt, expectedSpeakers: expected, audioPath: path, source: 'mic' })
    store.updateMeeting(id, { status: 'processing', durationMs, endedAt: startedAt + durationMs, savedAudioPath: file })
    this.processing = { id, stage: '正在读取录音…' }
    this.emit()
    this.hooks.onChanged(id)
    void this.runImport(id, title, file, path, asr, expected, opts.minutes !== false)
    return { ok: true, meetingId: id }
  }

  private async runImport(id: string, title: string, file: string, path: string, asr: AsrProvider, expected: number, withMinutes: boolean): Promise<void> {
    const stage = (text: string) => {
      if (this.processing?.id !== id || this.processing.stage === text) return
      this.processing = { id, stage: text }
      this.emit()
    }
    let total: number
    try {
      total = await convertAudio(file, path, (done, all) => stage(`正在读取录音（${Math.floor((done / all) * 100)}%）…`))
    } catch (err) {
      console.warn('[meeting] import convert failed:', err)
      removeFile(path)
      store.deleteMeeting(id)
      this.processing = null
      this.flash(`没能读取录音：${(err as Error).message || '文件读取失败'}`, 15_000)
      this.hooks.onChanged(id)
      return
    }
    // 首次使用时下载声纹模型（约 31MB）：说话人区分要用；下载失败照常转写
    if (!speakerModel.ready()) {
      stage('正在下载声纹模型…')
      await speakerModel.ensure().catch(() => undefined)
    }
    const t = this.newTrack(0, path, expected)
    const initialPrints = store.voiceprintVectors()
    this.printBaselines.set(
      id,
      new Map(initialPrints.map((p) => [p.id, { vector: p.vector, prototypes: p.prototypes, samples: p.samples }]))
    )
    const a: Active = {
      id,
      title,
      source: 'mic',
      appName: '',
      tracks: [t],
      prints: initialPrints,
      embeddings: new Map(),
      asr,
      words: listWords().map((w) => w.word),
      asrChain: Promise.resolve(),
      diarChain: Promise.resolve(),
      paused: false,
      elapsedBefore: 0,
      runningSince: 0,
      warned: false,
      lastRegroupAt: Date.now(),
      embedOk: 0,
      embedFailed: 0,
      echoNoticed: false,
      pending: 0,
      overloadNoticed: false,
      autoMic: false,
      micInUse: false
    }
    // 按 3 秒一块送入，等前面的句子识别得差不多再送下一块：积压少（不触发“电脑忙”降级，句内换人照常切分），进度也准
    const step = SAMPLE_RATE * 3
    try {
      for (let pos = 0; pos < total; pos += step) {
        t.written = Math.min(total, pos + step)
        if (t.denoise) this.sendToDenoiser(a, t)
        else {
          const upTo = t.written
          t.dnChain = t.dnChain.then(() => this.feedSegmenter(a, t, null, upTo))
        }
        await t.dnChain
        if (a.pending > 1) await a.asrChain
        this.regroupIfDue(a)
        stage(`正在转写录音（${Math.floor((t.written / total) * 100)}%）…`)
      }
      await this.drainSegmenter(a)
      await a.asrChain
      await a.diarChain
    } catch (err) {
      // 已转写的句子都已落库：照常整理，不丢已有的内容
      console.warn('[meeting] import transcribe failed:', err)
      this.flash('录音没能全部转写，已保留转写出的部分', 15_000)
    }
    try {
      closeSync(t.fd)
    } catch {
      /* noop */
    }
    for (const [s, e] of t.failed) await this.transcribeRange(id, 0, path, s, e, asr, a.words, null)
    await this.organize(id, a.embeddings, a.prints, withMinutes)
  }

  /** 重新生成纪要（改名、改归属后） */
  async regenerate(meetingId: string): Promise<{ ok: boolean; error?: string }> {
    if (this.processing) return { ok: false, error: '正在整理其他会议，请稍候' }
    this.processing = { id: meetingId, stage: '正在生成会议纪要…' }
    this.emit()
    try {
      return await this.generateMinutes(meetingId)
    } finally {
      this.processing = null
      this.emit()
      this.hooks.onChanged(meetingId)
    }
  }

  /** 改名（可选“记住这个声音”）；返回是否保存了声纹（没有声音特征时无法保存） */
  renameSpeaker(meetingId: string, speakerId: number, name: string, remember: boolean): { remembered: boolean } {
    const sp = store.getSpeaker(speakerId)
    if (!sp || sp.meeting_id !== meetingId) return { remembered: false }
    let remembered = false
    const clean = name.trim() || null
    const baselines = this.printBaselines.get(meetingId)
    const revertOldBaseline = (oldVpId: number | null, nextVpId: number | null) => {
      if (!baselines || !oldVpId || oldVpId === nextVpId || sp.auto_named) return
      if (!baselines.has(oldVpId)) return
      const stillUsed = store.listSpeakers(meetingId).some((s) => s.id !== speakerId && !s.auto_named && s.voiceprint_id === oldVpId)
      if (stillUsed) return
      const base = baselines.get(oldVpId) ?? null
      if (!base) {
        store.deleteVoiceprint(oldVpId)
        baselines.delete(oldVpId)
      } else {
        const oldVp = store.voiceprintVectors().find((p) => p.id === oldVpId)
        if (oldVp) store.saveVoiceprint({ id: oldVpId, name: oldVp.name, vector: base.vector, prototypes: base.prototypes, samples: base.samples })
      }
    }
    store.updateSpeaker(speakerId, { name: clean, autoNamed: false }) // 用户改过名：不再按声纹复核（D-042）
    // 旧声纹模型的会议：声纹与当前声纹库不可比，只改名不保存声纹（D-026）
    if (clean && remember && store.usesCurrentModel(meetingId)) {
      const emb = this.active?.id === meetingId ? this.active.embeddings : store.segmentEmbeddings(meetingId)
      const validSegs = store
        .listSegments(meetingId)
        .filter((s) => s.speakerId === speakerId && emb.has(s.id) && samplesToMs(s.endSample - s.startSample) >= MIN_EMBED_MS).length
      // 纯净声纹提取（D-053）：优先从该说话人的逐句声纹里剔除离群脏句并按时长加权，防止单句误分污染声纹库
      const v = this.cleanSpeakerVoiceprint(meetingId, sp.track, speakerId, emb) ?? this.speakerVector(meetingId, sp.track, speakerId)
      if (v) {
        const n = Math.max(1, validSegs)
        const allPrints = store.voiceprintVectors()
        // 仅当未更换名字时复用原 voiceprint_id；纠正自动误认或改换他人名字时只按新名字匹配，绝不篡改原主人声纹（D-053）
        const existing = resolveVoiceprintTarget(sp, clean, allPrints)
        if (!baselines && existing && !sp.auto_named && sp.voiceprint_id === existing.id && sp.name === clean) {
          // 已整理完的会议对同一说话人重复点确定：不重复累加样本数
          remembered = true
        } else {
          if (baselines && existing && !baselines.has(existing.id)) {
            baselines.set(existing.id, { vector: existing.vector, prototypes: existing.prototypes, samples: existing.samples })
          }
          const base = baselines ? (existing ? (baselines.get(existing.id) ?? null) : null) : existing
          const vector = base ? blendVoiceprint(base.vector, base.samples, v, n) : v
          const prototypes = base ? mergePrototypes(base.prototypes, v, undefined, n) : [v]
          const id = store.saveVoiceprint({ id: existing?.id, name: clean, vector, prototypes, samples: (base?.samples ?? 0) + n })
          if (baselines && !existing) baselines.set(id, null)
          revertOldBaseline(sp.voiceprint_id, id)
          store.updateSpeaker(speakerId, { voiceprintId: id })
          if (this.active) this.active.prints = store.voiceprintVectors()
          remembered = true
        }
      } else if (sp.voiceprint_id && sp.name !== clean) {
        revertOldBaseline(sp.voiceprint_id, null)
        store.updateSpeaker(speakerId, { voiceprintId: null })
        if (this.active) this.active.prints = store.voiceprintVectors()
      }
    } else if (sp.voiceprint_id) {
      revertOldBaseline(sp.voiceprint_id, null)
      store.updateSpeaker(speakerId, { voiceprintId: null })
      if (this.active) this.active.prints = store.voiceprintVectors()
    }
    this.hooks.onChanged(meetingId)
    return { remembered }
  }

  assignSegment(meetingId: string, segmentId: number, speakerId: number | 'new'): void {
    const seg = store.listSegments(meetingId).find((s) => s.id === segmentId)
    if (!seg) return
    // 说话人只在同一路之间改（现场的话不能归给线上的人）
    if (speakerId !== 'new' && store.getSpeaker(speakerId)?.track !== seg.track) return
    const target = speakerId === 'new' ? store.addSpeaker(meetingId, seg.track) : speakerId
    store.setSegmentSpeaker(segmentId, target, true)
    store.pruneSpeakers(meetingId)
    this.hooks.onChanged(meetingId)
  }

  /** 彻底删除指定的转写句子及其逐句声纹（D-054）；会中删除时同步清理内存声纹并重建在线归类器 */
  deleteSegments(meetingId: string, segmentIds: number[]): { ok: boolean; deleted: number; error?: string } {
    if (this.processing?.id === meetingId) return { ok: false, deleted: 0, error: '会议正在整理中，完成后再删减' }
    const row = store.getMeetingRow(meetingId)
    if (!row || row.deleted_at !== null) return { ok: false, deleted: 0, error: '会议不存在' }
    if (row.status === 'processing') return { ok: false, deleted: 0, error: '会议正在整理中，完成后再删减' }
    if (row.status === 'interrupted') return { ok: false, deleted: 0, error: '请先继续整理该会议后再删减' }
    const deleted = store.deleteSegments(meetingId, segmentIds)
    if (deleted > 0) {
      this.minutesCache.delete(meetingId)
      if (this.active?.id === meetingId) {
        for (const id of segmentIds) this.active.embeddings.delete(id)
        const remaining = store.listSegments(meetingId)
        for (const t of this.active.tracks) {
          const trackSegs = remaining.filter((s) => s.track === t.track)
          t.clusterer.clear()
          for (const s of trackSegs) {
            const v = this.active.embeddings.get(s.id)
            if (v && s.speakerId !== null) t.clusterer.seed(s.speakerId, v, samplesToMs(s.endSample - s.startSample))
          }
          t.lastSpeaker = trackSegs.at(-1)?.speakerId ?? null
        }
      }
      this.hooks.onChanged(meetingId)
    }
    return { ok: true, deleted }
  }

  mergeSpeakers(meetingId: string, from: number, into: number): void {
    if (from === into) return
    const a = store.getSpeaker(from)
    const b = store.getSpeaker(into)
    if (!a || !b || a.track !== b.track) return
    store.mergeSpeakers(from, into)
    if (this.active?.id === meetingId) this.track(this.active, a.track)?.clusterer.merge(from, into)
    this.hooks.onChanged(meetingId)
  }

  /** 设置页管理声纹模型：download / cancel / remove（会议进行或整理中不能删除） */
  speakerModelAction(action: 'download' | 'cancel' | 'remove'): { ok: boolean; error?: string } {
    if (action === 'download') void speakerModel.ensure()
    else if (action === 'cancel') speakerModel.cancel()
    else {
      if (this.active || this.processing) return { ok: false, error: '会议进行或整理中，不能删除声纹模型' }
      diarizer.stop()
      denoiser.stop()
      speakerModel.remove()
    }
    this.emit()
    return { ok: true }
  }

  /** 改某一路（0 = 现场 / 1 = 线上）的人数（AUTO_SPEAKERS = 自动）：会议中或会后都立即按新人数重新区分这一路的说话人（D-020、D-033、D-042） */
  setExpected(meetingId: string, count: number, track: MeetingTrack = 0): { ok: boolean; error?: string } {
    const n = speakerCount(count)
    const row = store.getMeetingRow(meetingId)
    if (row?.source === 'app') track = 1
    else if (row?.source !== 'mixed') track = 0
    store.setExpectedSpeakers(meetingId, n, track)
    saveSettings(track === 1 ? { meetingRemoteSpeakers: n } : { meetingSpeakers: n })
    const live = this.active?.id === meetingId ? this.active : null
    const liveTrack = live ? this.track(live, track) : undefined
    if (liveTrack) liveTrack.expected = n
    const embeddings = live ? live.embeddings : store.segmentEmbeddings(meetingId)
    const trackSegs = new Set(store.listSegments(meetingId).filter((s) => s.track === track).map((s) => s.id))
    if (![...embeddings.keys()].some((id) => trackSegs.has(id))) {
      this.hooks.onChanged(meetingId)
      return { ok: false, error: '这场会议没有保存逐句声纹（较早的会议），无法自动重新区分；可以手动合并说话人' }
    }
    const prints = live ? live.prints : store.voiceprintVectors()
    this.applyRegroup(meetingId, track, embeddings, prints, n, liveTrack ?? null)
    if (!live) store.relabelSpeakers(meetingId)
    this.hooks.onChanged(meetingId)
    return { ok: true }
  }

  /** 彻底删除会议（进行中的会议不能删；回收站里的会议由此删除，D-050） */
  delete(meetingId: string): boolean {
    if (this.active?.id === meetingId || this.processing?.id === meetingId) return false
    for (const path of store.deleteMeeting(meetingId)) removeFile(path)
    this.minutesCache.delete(meetingId)
    this.printBaselines.delete(meetingId)
    return true
  }

  /** 移入回收站（软删除，只标记不删数据，D-050）；进行中或整理中不能移入 */
  trash(meetingId: string): boolean {
    if (this.active?.id === meetingId || this.processing?.id === meetingId) return false
    if (!store.trashMeeting(meetingId)) return false
    this.hooks.onChanged(meetingId)
    return true
  }

  /** 从回收站恢复（回到原文件夹，D-050） */
  restore(meetingId: string): boolean {
    if (!store.restoreMeeting(meetingId)) return false
    this.hooks.onChanged(meetingId)
    return true
  }

  /** 启动时：上次异常退出留下的会议标为“异常中断”，等用户点“继续整理” */
  markInterrupted(): void {
    for (const row of store.unfinishedMeetings()) store.updateMeeting(row.id, { status: 'interrupted' })
  }

  // —— 内部 ——

  private elapsed(a: Active): number {
    return a.elapsedBefore + (a.runningSince ? Date.now() - a.runningSince : 0)
  }

  private tick(): void {
    const a = this.active
    if (!a || a.paused) return
    const e = this.elapsed(a)
    if (!a.warned && e >= MAX_MEETING_MS - WARN_BEFORE_MS) {
      a.warned = true
      this.flash('会议还有 5 分钟到达 4 小时上限，到时自动结束并整理')
    }
    if (e >= MAX_MEETING_MS) void this.stop()
    this.regroupIfDue(a)
  }

  /** 会议进行中（导入录音时同样）定期整体重新区分说话人：纠正早期在线归类的错误（不必等到会议结束） */
  private regroupIfDue(a: Active): void {
    if (a.tracks.some((t) => t.newSegments > 0) && Date.now() - a.lastRegroupAt >= REGROUP_EVERY_MS) {
      a.lastRegroupAt = Date.now()
      let changed = false
      for (const t of a.tracks) {
        if (!t.newSegments) continue
        t.newSegments = 0
        try {
          if (this.applyRegroup(a.id, t.track, a.embeddings, a.prints, t.expected, t).changed) changed = true
        } catch (err) {
          console.warn('[meeting] live regroup failed:', err)
        }
      }
      if (changed) this.hooks.onChanged(a.id)
    }
  }

  private flash(text: string, ttl = NOTICE_TTL_MS): void {
    this.notice = { text, until: Date.now() + ttl }
    this.emit()
  }

  private emit(): void {
    this.hooks.onLive(this.live())
  }

  /** 麦克风一路（麦克风 + 应用声音时）：先去掉外放的回声，剩下的部分各按一句处理 */
  private onUtterance(a: Active, t: Track, u: Utterance): void {
    const app = t.track === 0 ? this.track(a, 1) : undefined
    if (!app) return this.processUtterance(a, t, u)
    const parts = echoFree(t.audioPath, app.audioPath, u.start, u.end)
    if (parts.length === 1 && parts[0].start === u.start && parts[0].end === u.end) return this.processUtterance(a, t, u)
    if (!a.echoNoticed) {
      a.echoNoticed = true
      this.flash('检测到外放的回声：麦克风录到的对方声音已自动去掉；戴耳机效果更好', 10_000)
    }
    for (const p of parts) this.processUtterance(a, t, { start: p.start, end: p.end, pcm: u.pcm.subarray(p.start - u.start, p.end - u.start) })
  }

  /**
   * 一句话：先找句内换人的位置（真人对话常常不停顿就接话），按人切成几段；
   * 每段的声纹（mt-diarize，串行）与识别（串行）并行进行，两者都完成后落库。
   */
  private processUtterance(a: Active, t: Track, u: Utterance): void {
    const whole: Part[] = [{ start: u.start, end: u.end }]
    let canSplit = t.expected !== 1 && speakerModel.ready() && samplesToMs(u.end - u.start) >= MIN_SPLIT_MS
    // 积压太多（电脑忙）：只算整句声纹，不做句内换人切分，让识别先跟上
    if (canSplit && overloaded(a.pending)) {
      canSplit = false
      this.noticeOverload(a)
    }
    a.pending++
    // 已经区分出几个人（各至少说过 KNOWN_MIN_SEGMENTS 句）：按窗口与各人比较找换人位置（D-025）；
    // 会议刚开始还不知道各人的声音：用分段模型，带上句子前面一段录音做参考（分段模型在几秒的短片段里分不清人）
    const byWindows = canSplit && t.clusterer.countWith(KNOWN_MIN_SEGMENTS) >= 2
    const ctxStart = Math.max(0, u.start - TURN_CONTEXT_SAMPLES)
    const partsReady: Promise<Part[]> = !canSplit
      ? Promise.resolve(whole)
      : byWindows
        ? (a.diarChain = a.diarChain.then(() => this.splitWithWindows(t, u)).catch(() => whole)) as Promise<Part[]>
        : (a.diarChain = a.diarChain
            .then(() => diarizer.turns(t.audioPath, ctxStart, u.end - ctxStart))
            .then((r) => (r ? splitByTurns(u.start, u.end, turnsInUtterance(ctxStart, u.start, u.end, r)) : whole))
            .catch(() => whole)) as Promise<Part[]>
    // 切好后立刻排队算每段声纹（先裁掉句首句尾静音留白再抽声纹，D-053）；分段模型切出的同一人相邻段合回一段再识别
    const planned: Promise<VoicedPart[]> = partsReady.then(async (parts) => {
      const voiced = await Promise.all(
        parts.map(async (p) => ({
          ...p,
          v:
            samplesToMs(p.end - p.start) >= MIN_EMBED_MS
              ? ((await (a.diarChain = a.diarChain.then(() => this.embedTrimmed(t.audioPath, p.start, p.end)).catch(() => null))) as Float32Array | null)
              : null
        }))
      )
      return parts.length > 1 && !byWindows ? mergeAdjacentParts(voiced) : voiced
    })
    a.asrChain = a.asrChain.then(async () => {
      try {
        await this.transcribeParts(a, t, u, await planned)
      } finally {
        a.pending--
      }
    })
    // 声纹模型在会议中途下载完成：补做之前没有说话人的句子
    if (speakerModel.ready()) void a.asrChain.then(() => this.backfillIfNeeded(a))
  }

  /** 识别一句话切出的各段并落库（会议 asrChain 串行调用） */
  private async transcribeParts(a: Active, t: Track, u: Utterance, parts: VoicedPart[]): Promise<void> {
    for (const p of parts) {
      // 识别用原始录音（降噪后的声音只用于分句：弱的人声会被一起削掉，D-024），音量归一后识别
      // 降噪中途停用前分出的句子仍是降噪后的声音：同样从临时录音读原始音频
      const pcm = normalizeLoudness(t.denoise || t.denoiseStopped ? readRange(t.audioPath, p.start, p.end) : u.pcm.subarray(p.start - u.start, p.end - u.start))
      let text: string
      try {
        text = (await a.asr.transcribe(pcm16ToWav(pcm, SAMPLE_RATE, 1), { vocabulary: a.words })).text.trim()
      } catch (err) {
        console.warn('[meeting] transcribe failed:', err)
        t.failed.push([p.start, p.end])
        continue
      }
      if (!text || isHallucination(text)) continue
      const v = p.v
      if (v) a.embedOk++
      else if (speakerModel.ready() && samplesToMs(p.end - p.start) >= MIN_EMBED_MS && ++a.embedFailed === 3 && !a.embedOk) {
        this.flash('说话人区分暂时不可用（声纹计算失败），本场会议先只转写；结束后可手动标注说话人')
      }
      const speakerId = v ? this.assignSpeaker(a, t, v, samplesToMs(p.end - p.start)) : t.lastSpeaker
      const id = store.addSegment(a.id, { speakerId, startSample: p.start, endSample: p.end, text, embedding: v, track: t.track })
      if (v) a.embeddings.set(id, v)
      t.lastSpeaker = speakerId
      t.newSegments++
      this.hooks.onChanged(a.id)
    }
  }

  private backfilling = false
  private async backfillIfNeeded(a: Active): Promise<void> {
    if (this.backfilling) return
    const pending = store.listSegments(a.id).filter((s) => s.speakerId === null && !a.embeddings.has(s.id))
    if (!pending.length) return
    this.backfilling = true
    try {
      for (const s of pending) {
        const t = this.track(a, s.track)
        if (!t || samplesToMs(s.endSample - s.startSample) < MIN_EMBED_MS) continue
        const v = await (a.diarChain = a.diarChain.then(() => this.embedTrimmed(t.audioPath, s.startSample, s.endSample)).catch(() => null))
        if (!(v instanceof Float32Array)) continue
        a.embeddings.set(s.id, v)
        store.setSegmentEmbedding(s.id, v)
        store.setSegmentSpeaker(s.id, this.assignSpeaker(a, t, v, samplesToMs(s.endSample - s.startSample)))
      }
      this.hooks.onChanged(a.id)
    } finally {
      this.backfilling = false
    }
  }

  /** 按窗口找句内换人位置（在 diarChain 内调用）：每 0.5 秒取 1.5 秒算声纹，与已区分出的各人比较（splitByWindows） */
  private async splitWithWindows(t: Track, u: Utterance): Promise<Part[]> {
    const w = (SAMPLE_RATE * WINDOW_MS) / 1000
    const hop = (SAMPLE_RATE * WINDOW_HOP_MS) / 1000
    const vecs: Array<{ center: number; v: Float32Array }> = []
    for (let s = u.start; s + w <= u.end + hop / 2; s += hop) {
      const st = Math.min(s, u.end - w)
      const v = await diarizer.embed(t.audioPath, st, w)
      if (v) vecs.push({ center: st + w / 2, v })
    }
    const keys = vecs.length ? t.clusterer.scores(vecs[0].v, KNOWN_MIN_SEGMENTS).map((x) => x.key) : []
    if (keys.length < 2) return [{ start: u.start, end: u.end }]
    const wins = vecs.map(({ center, v }) => {
      const sc = new Map(t.clusterer.scores(v, KNOWN_MIN_SEGMENTS).map((x) => [x.key, x.sim]))
      return { center, scores: keys.map((k) => sc.get(k) ?? -1) }
    })
    // 切点挪到附近最安静处：窗口间隔 0.5 秒，原切点常落在字中间（合成接话实测：两人间有短停顿时切开后的错字率 1.9% → 0.7%）
    return snapCuts(splitByWindows(u.start, u.end, wins, (SAMPLE_RATE * WINDOW_MIN_PART_MS) / 1000), u.pcm, u.start)
  }

  /** 在线归类（名字由定期整体归类时按声纹库认出，见 applyRegroup） */
  private assignSpeaker(a: Active, t: Track, v: Float32Array, durMs?: number): number {
    return t.clusterer.assign(v, () => store.addSpeaker(a.id, t.track), t.expected === AUTO_SPEAKERS ? t.autoCap : t.expected, durMs).key
  }

  /** 抽声纹前裁掉句首句尾静音留白（D-053），减少房间底噪对短句声纹的污染 */
  private embedTrimmed(audioPath: string, start: number, end: number): Promise<Float32Array | null> {
    let from = start
    let to = end
    try {
      const raw = readRange(audioPath, start, end)
      if (raw.length) {
        const trimmed = trimSilenceRange(raw, start, end)
        from = trimmed.start
        to = trimmed.end
      }
    } catch {
      /* 读失败时直接按原范围提取 */
    }
    return diarizer.embed(audioPath, from, to - from)
  }

  private async transcribeRange(
    meetingId: string,
    track: MeetingTrack,
    audioPath: string,
    start: number,
    end: number,
    asr: AsrProvider,
    words: string[],
    speakerId: number | null
  ): Promise<void> {
    try {
      const pcm = normalizeLoudness(readRange(audioPath, start, end))
      const text = (await asr.transcribe(pcm16ToWav(pcm, SAMPLE_RATE, 1), { vocabulary: words })).text.trim()
      if (text && !isHallucination(text)) store.addSegment(meetingId, { speakerId, startSample: start, endSample: end, text, track })
    } catch (err) {
      console.warn('[meeting] retry transcribe failed:', err)
    }
  }

  /** 整理：（开启时）保存会议录音 → 整场重新归类说话人 →（可选）生成纪要 → 删除临时录音 */
  private async organize(meetingId: string, embeddings: Map<number, Float32Array>, prints: Active['prints'], withMinutes: boolean): Promise<void> {
    await this.keepRecording(meetingId)
    this.processing = { id: meetingId, stage: '正在整理说话人…' }
    this.emit()
    try {
      await this.reclusterMeeting(meetingId, embeddings, prints)
    } catch (err) {
      console.warn('[meeting] recluster failed:', err)
    }
    this.hooks.onChanged(meetingId)
    if (withMinutes) {
      this.processing = { id: meetingId, stage: '正在生成会议纪要…' }
      this.emit()
      await this.generateMinutes(meetingId)
    }
    const row = store.getMeetingRow(meetingId)
    removeFile(row?.audio_path ?? null)
    removeFile(row?.app_audio_path ?? null)
    store.updateMeeting(meetingId, { status: 'done', audioPath: null, appAudioPath: null })
    this.printBaselines.delete(meetingId)
    this.processing = null
    this.emit()
    this.hooks.onChanged(meetingId)
  }

  /**
   * 保存会议录音（D-044）：设置里开启时，把临时录音写成一个 WAV（两路混成一路）放到用户选的文件夹；
   * 文件夹不可写（移动硬盘拔掉、被删除）时存到应用数据目录的 saved-recordings 并提示。最先做，免得纪要失败或退出时录音已被删掉。
   */
  private async keepRecording(meetingId: string): Promise<void> {
    const settings = loadSettings()
    const row = store.getMeetingRow(meetingId)
    if (!settings.meetingSaveAudio || !row || row.saved_audio_path) return
    const paths = store.trackPaths(row).flatMap(([, p]) => (p && existsSync(p) ? [p] : []))
    if (!paths.length) return
    this.processing = { id: meetingId, stage: '正在保存会议录音…' }
    this.emit()
    const file = recordingFileName(row.title, row.started_at)
    const fallback = join(app.getPath('userData'), 'saved-recordings')
    const dirs = [...new Set([settings.meetingAudioDir.trim() || fallback, fallback])]
    for (const dir of dirs) {
      try {
        const dest = uniquePath(dir, file)
        await saveRecording(paths, dest)
        store.updateMeeting(meetingId, { savedAudioPath: dest })
        if (dir !== dirs[0]) this.flash(`会议录音没能存到「${dirs[0]}」，已存到应用数据目录：在会议详情里点「显示录音」可以找到`, 20_000)
        return
      } catch (err) {
        console.warn('[meeting] save recording failed:', dir, err)
      }
    }
    this.flash('会议录音没能保存（磁盘空间不足或没有写入权限），转写不受影响', 20_000)
  }

  /** 这场会议保存下来的录音路径（D-044）；没保存、或文件已被移走删除时为 null */
  savedRecording(meetingId: string): string | null {
    const path = store.getMeetingRow(meetingId)?.saved_audio_path
    return path && existsSync(path) ? path : null
  }

  private async reclusterMeeting(meetingId: string, embeddings: Map<number, Float32Array>, prints: Active['prints']): Promise<void> {
    let row = store.getMeetingRow(meetingId)
    if (!row) return
    const paths = store.trackPaths(row)
    const hasAudio = paths.some(([, p]) => p && existsSync(p))
    // 旧声纹模型录的会议（升级前异常中断）：临时录音还在就用当前模型重算全部声纹，否则不与声纹库比较（D-026）
    if (!store.usesCurrentModel(meetingId)) {
      if (hasAudio && speakerModel.ready()) {
        store.resetEmbeddings(meetingId)
        embeddings.clear()
        row = store.getMeetingRow(meetingId)!
      } else prints = []
    }
    for (const [id, v] of store.segmentEmbeddings(meetingId)) if (!embeddings.has(id)) embeddings.set(id, v)
    const segments = store.listSegments(meetingId)
    // 缺声纹的句子（异常恢复、模型下载较晚）从临时录音补算（先裁掉首尾静音留白，D-053）
    if (speakerModel.ready()) {
      for (const s of segments) {
        const path = paths.find(([tr]) => tr === s.track)?.[1]
        if (!path || !existsSync(path) || embeddings.has(s.id) || samplesToMs(s.endSample - s.startSample) < MIN_EMBED_MS) continue
        const v = await this.embedTrimmed(path, s.startSample, s.endSample)
        if (v) {
          embeddings.set(s.id, v)
          store.setSegmentEmbedding(s.id, v)
        }
      }
    }
    if (!embeddings.size) return
    // 同一声纹被认出两次（同一路里）：先合并
    const byPrint = new Map<string, number>()
    for (const sp of store.listSpeakers(meetingId)) {
      if (!sp.voiceprint_id) continue
      const key = `${sp.track}:${sp.voiceprint_id}`
      const first = byPrint.get(key)
      if (first) store.mergeSpeakers(sp.id, first)
      else byPrint.set(key, sp.id)
    }
    for (const [track, trackPath] of paths) {
      const expected = store.expectedOf(row, track)
      // 还没有说话人的句子先在线归类，再整体重新归类（每一路各自进行）
      const online = new OnlineClusterer()
      const trackSegs = segments.filter((s) => s.track === track)
      for (const s of trackSegs) {
        const v = embeddings.get(s.id)
        if (v && s.speakerId !== null) online.seed(s.speakerId, v, samplesToMs(s.endSample - s.startSample))
      }
      for (const s of trackSegs) {
        const v = embeddings.get(s.id)
        if (v && s.speakerId === null) {
          const { key } = online.assign(v, () => store.addSpeaker(meetingId, track), expected || Infinity, samplesToMs(s.endSample - s.startSample))
          store.setSegmentSpeaker(s.id, key)
          s.speakerId = key
        }
      }
      let means = this.applyRegroup(meetingId, track, embeddings, prints, expected ?? null, null)
      // 会后/导入全局精分（D-053）：临时录音还在且已分出 ≥2 人时，用全场已知说话人质心复查疑似混入多人的长段并按窗口重切
      if (trackPath && existsSync(trackPath) && speakerModel.ready() && expected !== 1 && means.size >= 2) {
        if (await this.resplitMixedSegments(meetingId, track, trackPath, embeddings, means)) {
          means = this.applyRegroup(meetingId, track, embeddings, prints, expected ?? null, null)
        }
      }
      const counts = new Map<number, number>()
      for (const s of store.listSegments(meetingId)) if (s.track === track && s.speakerId !== null && embeddings.has(s.id)) counts.set(s.speakerId, (counts.get(s.speakerId) ?? 0) + 1)
      // 保存每人的声音特征（D-016：用于会后“记住这个声音”）；只更新用户手动确认过名字的说话人，禁止自动认出反向污染声纹库（D-053）
      const baselines = this.printBaselines.get(meetingId)
      const latestPrints = store.usesCurrentModel(meetingId) ? store.voiceprintVectors() : []
      for (const sp of store.listSpeakers(meetingId)) {
        const c = means.get(sp.id)
        if (!c || sp.track !== track) continue
        store.updateSpeaker(sp.id, { centroid: c })
        if (sp.voiceprint_id && sp.name && !sp.auto_named && baselines) {
          const vp = latestPrints.find((p) => p.id === sp.voiceprint_id)
          const n = counts.get(sp.id) ?? 0
          const clean = this.cleanSpeakerVoiceprint(meetingId, track, sp.id, embeddings) ?? c
          if (vp && n) {
            const base = baselines.has(vp.id) ? (baselines.get(vp.id) ?? null) : { vector: vp.vector, prototypes: vp.prototypes, samples: vp.samples }
            store.saveVoiceprint({
              id: vp.id,
              name: vp.name,
              vector: base ? blendVoiceprint(base.vector, base.samples, clean, n) : clean,
              prototypes: base ? mergePrototypes(base.prototypes, clean, undefined, n) : [clean],
              samples: (base?.samples ?? 0) + n
            })
          }
        }
      }
    }
    store.relabelSpeakers(meetingId) // 「说话人 N」按出场顺序重新编号
  }

  /**
   * 会后/导入全局精分（D-053）：对疑似混入多人的长段（≥ 3.5 秒，次优说话人接近），
   * 用全场整理出的各说话人质心跑 1.5 秒滑窗重新切分、合并相邻同人子段后再重转写；任一子段失败或丢字时保留原段（D-008）。
   */
  private async resplitMixedSegments(
    meetingId: string,
    track: MeetingTrack,
    audioPath: string,
    embeddings: Map<number, Float32Array>,
    means: Map<number, Float32Array>
  ): Promise<boolean> {
    const segs = store.listSegments(meetingId).filter((s) => s.track === track)
    const suspicious = findSuspiciousMixed(
      segs.map((s) => ({ id: s.id, speaker: s.speakerId, v: embeddings.get(s.id) ?? null, durMs: samplesToMs(s.endSample - s.startSample), locked: s.locked })),
      means
    )
    if (!suspicious.length) return false
    const speakerIds = [...means.keys()]
    const w = (SAMPLE_RATE * WINDOW_MS) / 1000
    const hop = (SAMPLE_RATE * WINDOW_HOP_MS) / 1000
    const minPart = (SAMPLE_RATE * WINDOW_MIN_PART_MS) / 1000
    let asr: AsrProvider | null = null
    let words: string[] = []
    let splitAny = false

    for (const segId of suspicious) {
      const seg = segs.find((s) => s.id === segId)
      if (!seg) continue
      const vecs: Array<{ center: number; v: Float32Array }> = []
      for (let s = seg.startSample; s + w <= seg.endSample + hop / 2; s += hop) {
        const st = Math.min(s, seg.endSample - w)
        const v = await diarizer.embed(audioPath, st, w).catch(() => null)
        if (v) vecs.push({ center: st + w / 2, v })
      }
      if (vecs.length < 2) continue
      const wins = vecs.map(({ center, v }) => {
        const u = normalize(v)
        return { center, scores: speakerIds.map((sp) => dot(u, means.get(sp)!)) }
      })
      const rawPcm = readRange(audioPath, seg.startSample, seg.endSample)
      const parts = snapCuts(splitByWindows(seg.startSample, seg.endSample, wins, minPart), rawPcm, seg.startSample)
      if (parts.length < 2) continue

      const assigned: AssignedPart[] = []
      for (const p of parts) {
        const v = samplesToMs(p.end - p.start) >= MIN_EMBED_MS ? await this.embedTrimmed(audioPath, p.start, p.end).catch(() => null) : null
        let spId = seg.speakerId
        if (v) {
          const u = normalize(v)
          let bestSp = speakerIds[0]
          let bestSim = -Infinity
          for (const sp of speakerIds) {
            const sc = dot(u, means.get(sp)!)
            if (sc > bestSim) {
              bestSim = sc
              bestSp = sp
            }
          }
          spId = bestSp
        } else if (assigned.length) {
          spId = assigned.at(-1)!.speakerId
        }
        assigned.push({ speakerId: spId, startSample: p.start, endSample: p.end, embedding: v })
      }
      const mergedParts = mergeAssignedParts(assigned, SAMPLE_RATE)
      if (mergedParts.length < 2) continue

      if (!asr) {
        const candidateAsr = meetingAsr(loadSettings())
        if (typeof candidateAsr === 'string') return false
        asr = candidateAsr
        words = listWords().map((wd) => wd.word)
      }

      const nextParts: Array<{ speakerId: number | null; startSample: number; endSample: number; text: string; embedding: Float32Array | null; track: MeetingTrack }> = []
      let failed = false
      for (const mp of mergedParts) {
        try {
          const pcm = normalizeLoudness(readRange(audioPath, mp.startSample, mp.endSample))
          const text = (await asr.transcribe(pcm16ToWav(pcm, SAMPLE_RATE, 1), { vocabulary: words })).text.trim()
          if (!text || isHallucination(text)) {
            failed = true
            break
          }
          nextParts.push({ speakerId: mp.speakerId, startSample: mp.startSample, endSample: mp.endSample, text, embedding: mp.embedding, track })
        } catch {
          failed = true
          break
        }
      }
      if (failed || !canReplaceResplit(seg.text, nextParts.map((p) => p.text))) continue
      const inserted = store.replaceSegment(meetingId, seg.id, nextParts)
      embeddings.delete(seg.id)
      for (const row of inserted) if (row.embedding) embeddings.set(row.id, row.embedding)
      splitAny = true
    }
    return splitAny
  }

  /**
   * 整体重新区分某一路的说话人并写回：段的归属、被合并的说话人、按声纹库认名字；live 时同步重建这一路的在线归类器。
   * 返回每个说话人的平均向量；有改动时返回值的 changed 标记见调用方（live 用于决定是否刷新界面）。
   */
  private applyRegroup(
    meetingId: string,
    track: MeetingTrack,
    embeddings: Map<number, Float32Array>,
    prints: Active['prints'],
    expected: number | null,
    live: Track | null
  ): Map<number, Float32Array> & { changed?: boolean } {
    const segs = store.listSegments(meetingId).filter((s) => s.track === track)
    const activePrints = store.usesCurrentModel(meetingId) ? prints : [] // 旧声纹模型的会议不认（D-026）
    // 用户起过名的人不被并掉（名字跟着他大多数句子走，混进来的别人的句子照常挪走，见 regroup）；声纹自动认出的名字不算——名字随后复核（D-042）
    const named = new Set(store.listSpeakers(meetingId).filter((s) => s.name && !s.auto_named && s.track === track).map((s) => s.id))
    const items: ClusterItem[] = segs.map((s) => ({
      id: s.id,
      speaker: s.speakerId,
      v: embeddings.get(s.id) ?? null,
      durMs: samplesToMs(s.endSample - s.startSample),
      startMs: samplesToMs(s.startSample),
      endMs: samplesToMs(s.endSample),
      locked: s.locked
    }))
    const knownPrints = activePrints.map((p) => ({ id: p.id, vector: p.vector, prototypes: p.prototypes }))
    const result = regroup(items, { expected, named, knownPrints, create: () => store.addSpeaker(meetingId, track) })
    let changed = false
    for (const s of segs) {
      const target = result.assign.get(s.id)
      if (target !== undefined && target !== s.speakerId) {
        store.setSegmentSpeaker(s.id, target)
        changed = true
      }
    }
    store.pruneSpeakers(meetingId)
    // 声纹自动认出的名字先复核：组里的人变了、分数掉到 PRINT_KEEP 以下就撤掉，下面重新认（D-042、D-053）
    for (const sp of store.listSpeakers(meetingId)) {
      if (sp.track !== track || !sp.auto_named || !sp.voiceprint_id) continue
      const mean = result.means.get(sp.id)
      const vp = activePrints.find((p) => p.id === sp.voiceprint_id)
      // 这一组可用的声纹太少（短句为主）、声纹已被删除：保留原名
      if (!mean || !vp || (result.sizes.get(sp.id) ?? 0) < PRINT_MIN_SEGMENTS || voiceprintScore(mean, vp.prototypes, vp.vector) >= PRINT_KEEP) continue
      store.updateSpeaker(sp.id, { name: null, voiceprintId: null, autoNamed: false })
      changed = true
    }
    // 还没有名字的人：用整组声音按多原型声纹库认（D-022、D-053；本场已用过的声纹不再给别人，两路一起算）
    let speakers = store.listSpeakers(meetingId)
    const taken = new Set(speakers.flatMap((sp) => (sp.voiceprint_id ? [sp.voiceprint_id] : [])))
    const groups = speakers.flatMap((sp) => {
      const mean = result.means.get(sp.id)
      return !sp.name && sp.track === track && mean ? [{ key: sp.id, mean, n: result.sizes.get(sp.id) ?? 0 }] : []
    })
    for (const [key, id] of identifySpeakers(groups, activePrints, taken)) {
      const vp = activePrints.find((p) => p.id === id)
      if (!vp) continue
      store.updateSpeaker(key, { name: vp.name, voiceprintId: vp.id, autoNamed: true })
      changed = true
    }
    // 自动人数：同一个声纹的人被拆成了两组（还没名字的一组也很像这一路里已认出的某人，且最像的就是他）——并回去（D-042、D-053）
    const moved = new Map<number, number>()
    if (expected === AUTO_SPEAKERS) {
      speakers = store.listSpeakers(meetingId)
      const holders = speakers.filter((sp) => sp.track === track && sp.voiceprint_id && result.means.has(sp.id))
      for (const sp of speakers) {
        const mean = result.means.get(sp.id)
        const n = result.sizes.get(sp.id) ?? 0
        if (sp.track !== track || sp.name || !mean || n < PRINT_MIN_SEGMENTS) continue
        if (segs.some((s) => s.locked && result.assign.get(s.id) === sp.id)) continue // 用户手动指定过句子的人不动
        let best: { id: number; s: number } | null = null
        for (const p of activePrints) {
          const s = voiceprintScore(mean, p.prototypes, p.vector)
          if (!best || s > best.s) best = { id: p.id, s }
        }
        const holder = best && best.s >= PRINT_MATCH ? holders.find((h) => h.voiceprint_id === best!.id) : undefined
        if (!holder) continue
        store.mergeSpeakers(sp.id, holder.id)
        moved.set(sp.id, holder.id)
        const hm = result.means.get(holder.id)!
        const hn = result.sizes.get(holder.id) ?? 0
        result.means.set(holder.id, blendVoiceprint(hm, hn, mean, n))
        result.sizes.set(holder.id, hn + n)
        result.means.delete(sp.id)
        result.sizes.delete(sp.id)
        changed = true
      }
    }
    const finalOf = (sp: number | undefined) => (sp === undefined ? sp : (moved.get(sp) ?? sp))
    if (live) {
      live.clusterer.clear()
      for (const s of segs) {
        const v = embeddings.get(s.id)
        const sp = finalOf(result.assign.get(s.id))
        if (v && sp !== undefined) live.clusterer.seed(sp, v, samplesToMs(s.endSample - s.startSample))
      }
      const last = segs.at(-1)
      if (last) live.lastSpeaker = finalOf(result.assign.get(last.id)) ?? live.lastSpeaker
      live.autoCap = Math.max(2, result.means.size + 1)
    }
    return Object.assign(result.means, { changed })
  }

  /** 从该说话人的逐句声纹里提取纯净声纹（剔除离群脏句并按有效时长加权，D-053） */
  private cleanSpeakerVoiceprint(
    meetingId: string,
    track: MeetingTrack,
    speakerId: number,
    cachedEmbeddings?: Map<number, Float32Array>
  ): Float32Array | null {
    const emb = cachedEmbeddings ?? (this.active?.id === meetingId ? this.active.embeddings : store.segmentEmbeddings(meetingId))
    const segs = store.listSegments(meetingId).filter((s) => s.track === track && s.speakerId === speakerId)
    const items: Array<{ v: Float32Array; durMs: number }> = []
    for (const s of segs) {
      const v = emb.get(s.id)
      if (v) items.push({ v, durMs: samplesToMs(s.endSample - s.startSample) })
    }
    return extractVoiceprint(items)
  }

  private speakerVector(meetingId: string, track: MeetingTrack, speakerId: number): Float32Array | null {
    if (this.active?.id === meetingId) {
      const c = this.track(this.active, track)?.clusterer.centroid(speakerId)
      if (c) return c
    }
    return store.getSpeaker(speakerId)?.centroid ?? null
  }

  private async generateMinutes(meetingId: string): Promise<{ ok: boolean; error?: string }> {
    const detail = store.getMeetingDetail(meetingId)
    if (!detail) return { ok: false, error: '会议不存在' }
    const settings = loadSettings()
    const key = hasKey('llm') ? getKey('llm') : ''
    if (!key) {
      const error = '未配置 LLM：在设置 → 润色 LLM 里填写 API Key 后，点「生成纪要」'
      store.updateMeeting(meetingId, { minutesError: error })
      return { ok: false, error }
    }
    const names = new Map(detail.speakerList.map((s) => [s.id, s.displayName]))
    const lines = buildTranscript(detail.segments.map((s) => ({ startMs: s.startMs, speaker: (s.speakerId !== null && names.get(s.speakerId)) || '未区分', text: s.text })))
    if (!lines.length) {
      const error = '没有转写内容，无法生成纪要'
      store.updateMeeting(meetingId, { minutesError: error })
      return { ok: false, error }
    }
    try {
      // 流式接收：连续 3 分钟没有任何输出（含思考过程）才算超时（GLM-5.3 等强制深度思考，长转写稿要先想几分钟）
      const llm = new LlmPolisher(settings, key, 180_000)
      const speakers = detail.speakerList.map((s) => s.displayName)
      let cache = this.minutesCache.get(meetingId)
      if (!cache) this.minutesCache.set(meetingId, (cache = new Map()))
      // 长会议：均分成段、最多 3 段同时整理、提要太多时逐层合并（minutes.ts 的 generateMinutesBody）
      const body = await generateMinutesBody(lines, speakers, {
        complete: (system, user) => llm.complete(system, user),
        cache,
        // 本地模型（ollama 等）一次通常只能算一个请求，且常被默认 4k token 的上下文约束：
        // 串行请求、每段缩小到约 3000 字，并发只会把请求排在服务器队列里，等不到第一个字就超时（D-047）
        ...(isLocalEndpoint(settings.llm.baseUrl) ? { concurrency: 1, maxChars: LOCAL_CHUNK_CHARS } : {}),
        progress: (stage) => {
          this.processing = { id: meetingId, stage }
          this.emit()
        }
      })
      // 正文里的说话人名字在本地加粗（复制、导出也带着），不交给模型
      const minutes = `${minutesHeader({ title: detail.title, startedAt: detail.startedAt, durationMs: detail.durationMs, speakers })}\n${markSpeakerNames(cleanMinutesBody(body), speakers)}\n`
      store.updateMeeting(meetingId, { minutes, minutesError: null })
      this.minutesCache.delete(meetingId)
      // 内容分析生成图表（D-048）：从纪要提炼 Mermaid 图，有适合画的内容才有；失败只影响图表，不影响已保存的纪要
      try {
        this.processing = { id: meetingId, stage: '正在分析内容、生成图表…' }
        this.emit()
        const diagrams = await generateDiagrams(minutes, { complete: (system, user) => llm.complete(system, user) })
        store.updateMeeting(meetingId, { diagrams: diagrams.length ? JSON.stringify(diagrams) : null })
      } catch (err) {
        console.warn('[meeting] diagrams failed:', err)
      }
      return { ok: true }
    } catch (err) {
      // 转写稿已完整保存（D-008 的会议版），只记录纪要失败的原因
      const error = `纪要生成失败：${err instanceof Error ? err.message.slice(0, 200) : String(err)}`
      store.updateMeeting(meetingId, { minutesError: error })
      return { ok: false, error }
    }
  }
}

/** 参会人数：1～MAX_SPEAKERS，或 AUTO_SPEAKERS（按声音判断，D-042）；无效时取自动 */
/** 会议用的识别：内置引擎没下载模型时返回提示 */
function meetingAsr(settings: ReturnType<typeof loadSettings>): AsrProvider | string {
  if (settings.asr.provider !== 'builtin') return createAsrProvider(settings, getKey('asr'))
  if (!builtinReady(settings)) return '还没有下载语音识别模型：请先在设置 → 语音识别里下载'
  prewarmBuiltin(settings)
  return createBuiltinAsr(settings)
}

function speakerCount(n: number | null | undefined): number {
  return n && Number.isInteger(n) && n >= 1 ? Math.min(n, MAX_SPEAKERS) : AUTO_SPEAKERS
}

function defaultTitle(ts: number): string {
  const d = new Date(ts)
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日 ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')} 的会议`
}

/**
 * 麦克风一路 [start, end) 去掉外放回声后保留的段（D-033）：与应用声音同一时刻（前后各多取一点，容许延迟与两路误差）比较。
 * 应用声音还没写到的部分按无声处理。
 */
function echoFree(micPath: string, appPath: string, start: number, end: number): Part[] {
  try {
    const mic = readRange(micPath, start, end)
    const from = start - ECHO_LEAD
    const appPcm = new Int16Array(end + ECHO_AHEAD - from)
    const got = readRange(appPath, Math.max(0, from), end + ECHO_AHEAD)
    appPcm.set(got.subarray(0, appPcm.length - Math.max(0, -from)), Math.max(0, -from))
    const keep = removeEcho(start, start + mic.length, mic, appPcm).keep
    // 暂停、结束时分句把最后不满一帧的部分补齐成整帧，句子比临时录音长一点：没去掉任何部分时按原句返回（否则误报“外放回声”）
    return keep.length === 1 && keep[0].start === start && keep[0].end === start + mic.length ? [{ start, end }] : keep
  } catch (err) {
    console.warn('[meeting] echo check failed:', err)
    return [{ start, end }]
  }
}

/** 读出临时录音 [start, end) 这段（文件比 end 短时只返回已有部分） */
function readRange(path: string, start: number, end: number): Int16Array {
  const pcm = new Int16Array(Math.max(0, end - start))
  let off = 0
  readPcm(path, start, end - start, (c) => {
    pcm.set(c, off)
    off += c.length
  })
  return pcm.subarray(0, off)
}

function readPcm(path: string, start: number, count: number, onChunk: (pcm: Int16Array) => void): void {
  if (count <= 0) return
  const fd = openSync(path, 'r')
  try {
    const CHUNK = SAMPLE_RATE * 10
    let pos = start
    const end = start + count
    while (pos < end) {
      const n = Math.min(CHUNK, end - pos)
      const buf = Buffer.alloc(n * 2)
      const got = readSync(fd, buf, 0, buf.length, pos * 2)
      if (got <= 0) break
      onChunk(new Int16Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + (got - (got % 2)))))
      pos += Math.floor(got / 2)
    }
  } finally {
    closeSync(fd)
  }
}

function removeFile(path: string | null): void {
  if (!path) return
  try {
    if (existsSync(path)) unlinkSync(path)
  } catch (err) {
    console.warn('[meeting] remove audio failed:', err)
  }
}

export { store as meetingStore }
