# 2026-12-03 会议说话人区分与声纹识别准确率优化（D-053）

## 范围

- 关联：D-053、GAP-035、MEET-046。
- 做了：
  1. 时长加权聚类（`segmentWeight`）：压低 <1.5s 短碎句权重，稳定说话人质心、组内一致度与自动人数判断。
  2. 抽声纹前裁剪句首/句尾静音留白（`trimSilenceRange`）：减少房间底噪对短句声纹的污染。
  3. 短句时间连续性平滑与无声纹短段近邻归属：减少短回应在两人间闪烁。
  4. 纯净声纹提取（`extractVoiceprint` 等权留一法剔除离群脏句再按时长加权）+ 禁止 `auto_named` 自动覆写已保存声纹 + 会议内纠正误认名字防篡改原主人声纹（`resolveVoiceprintTarget`）及开场基线防重复累加，阻断声纹库污染漂移。
  5. 跨信道多原型声纹（`voiceprints.prototypes` 增量迁移，每人最多 5 个原型，同信道 ≥0.75 融合、满 3 句才新增跨信道原型、认人联合主均值与多原型）+ 自动人数下已知声纹先验保护（2～3 句小发言量熟人不被吞并）。
  6. 会后/导入全局混合段复查重切（`findSuspiciousMixed` 排除远场单人低分段 + `mergeAssignedParts` 合并相邻同人子段 + `canReplaceResplit` 字数守卫 + 原子 `replaceSegment`，任一子段失败或丢字保留原段，遵循 D-008）。
- 刻意没做：未更换底层声纹模型（`ERes2NetV2`）或引入新第三方推理框架（如 Sortformer 离线 ONNX，留作后续用真实远场集 A/B 评测后决策）。

## 改动

- [cluster.ts](../../../src/main/meeting/cluster.ts)：加权 `Group` / `OnlineClusterer` / `regroup`、短句时间平滑、已知声纹先验、`extractVoiceprint`、`mergePrototypes`、`encodePrototypes` / `decodePrototypes`、`voiceprintScore`、`findSuspiciousMixed`。
- [segmenter.ts](../../../src/main/meeting/segmenter.ts)：新增 `trimSilenceRange`。
- [store.ts](../../../src/main/meeting/store.ts)、[history.ts](../../../src/main/history.ts)：新增幂等迁移 `ensureVoiceprintSchema`（`voiceprints.prototypes`）、多原型读写、原子替换 `replaceSegment`。
- [meeting/index.ts](../../../src/main/meeting/index.ts)：接入静音裁剪抽声纹、时长权重、时间线与先验参数、纯净声纹保存、禁自动覆写声纹与会后混合段全局精分。
- [meeting.test.ts](../../../test/meeting.test.ts)、[meeting-voiceprints.test.ts](../../../test/meeting-voiceprints.test.ts)、[meeting-folders.test.ts](../../../test/meeting-folders.test.ts)：补充 13 组新测试（含抗爆音静音裁剪、长句污染剔除、改名防串扰、重切防丢字及带时间线的真人短句全组合回归）。

## 验证

- `npm run typecheck`：通过。
- `npm run test`：206 个用例，194 通过 / 0 失败 / 12 跳过（Windows 专有测试）。
- `npm run build`：通过。
- `npm run docs:check`：通过。

## 遗留

- GAP-035（MEET-046）待真实线下/线上多场会议验证体感准确率；若后续需要进一步压低远场抢话错误率，可在公开数据集上 A/B 实测 `reverb-diarization-v1` 与离线 `Sortformer`。
