# 2026-12-06 会议转写内容删减（D-054）

## 范围

- 关联：D-054、GAP-036、MEET-047。
- 目标：支持在会议进行中（录音 / 暂停）及会后（已完成）彻底删减误录的无关转写内容（例如中途接听电话忘记暂停），支持单句菜单删除与批量多选（整段勾选 + Shift 连续选中区间）。
- 刻意未做：不做软删除/隐藏恢复（按用户确认采用彻底删除不留隐私痕迹）；不做单句文本编辑；不修改用户另存到文件夹的 WAV 录音文件。

## 改动

- 存储与主进程：`src/main/meeting/store.ts` 新增 `deleteSegments`（按 500 条分片事务删除 `meeting_segments` 行、跨会议 ID 隔离、限制仅允许 `recording` / `paused` / `done` 且非回收站会议、自动 `pruneSpeakers` 清理无发言说话人且保持其余说话人原编号）；`src/main/meeting/index.ts` 新增 `MeetingManager.deleteSegments`（会中删除时同步清理 `active.embeddings` 并重建受影响轨道的 `OnlineClusterer` 与 `lastSpeaker`）。
- 共享与 IPC：`src/shared/transcript-selection.ts` 提供多选区间纯逻辑（单句切换、Shift 正反向连选/取消、整段勾选、刷新裁剪）；四处同步新增 `IPC.meetingDeleteSegments` / `meeting.deleteSegments`（`src/shared/types.ts`、`src/shared/api.ts`、`src/preload/index.ts`、`src/main/index.ts`）。
- 渲染端界面：`src/renderer/hub/util.ts` 为 `PopoverItem` 增加 `danger` 样式；`src/renderer/hub/index.html`、`style.css`、`meeting.ts` 在单句菜单新增「删除这句话」，在转写区右上新增「删减转写」批量多选模式（吸顶操作条、整段复选框、Shift 连选区间、实时刷新不跳滚动条、删前确认、已有纪要时提示重新生成）。
- 测试与文档：新增 `test/meeting-trim.test.ts`；同步 `docs/decisions/`（D-054）、`docs/requirements/meeting.md`、`docs/contracts/ipc.md`、`docs/acceptance/meeting.md`（MEET-047）、`docs/glossary.md`、`docs/implementation/gap-ledger.md`（GAP-036）、`docs/STATUS.md`。

## 验证

- `npm run typecheck`：通过。
- `npm run test`：通过（211 项测试中 199 通过、0 失败、12 项 Windows 原生测试在 macOS 跳过；含新增 `test/meeting-trim.test.ts` 5 组）。
- `npm run build`：通过（main / preload / renderer 均编译成功）。
- `npm run docs:check`：通过。

## 遗留

- GAP-036（MEET-047）待真机交互验收（会中 / 会后单句删除、批量整段与 Shift 连选区间删除、重新生成纪要验证）。
