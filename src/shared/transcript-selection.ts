/**
 * 会议转写批量删减的多选区间纯逻辑（D-054）：
 * 支持单句切换、按住 Shift 连续选中/取消区间、整段勾选以及实时刷新后的有效项裁剪。
 */

export interface TrimSelection {
  selected: Set<number>
  anchorId: number | null
  anchorAction: 'add' | 'remove'
}

export function createTrimSelection(): TrimSelection {
  return { selected: new Set(), anchorId: null, anchorAction: 'add' }
}

function applyRange(orderedIds: readonly number[], next: Set<number>, lo: number, hi: number, action: 'add' | 'remove'): void {
  for (let i = lo; i <= hi; i++) {
    if (action === 'add') next.add(orderedIds[i])
    else next.delete(orderedIds[i])
  }
}

/** 切换单句选中状态；按住 Shift 且已有有效锚点时，按上次操作方向连续勾选或取消整段区间 */
export function toggleSegmentSelection(
  orderedIds: readonly number[],
  state: TrimSelection,
  id: number,
  shiftKey: boolean
): TrimSelection {
  const idx = orderedIds.indexOf(id)
  if (idx < 0) return state
  const next = new Set(state.selected)
  const anchorIdx = shiftKey && state.anchorId !== null ? orderedIds.indexOf(state.anchorId) : -1
  if (anchorIdx >= 0) {
    applyRange(orderedIds, next, Math.min(anchorIdx, idx), Math.max(anchorIdx, idx), state.anchorAction)
    return { selected: next, anchorId: id, anchorAction: state.anchorAction }
  }
  const action: 'add' | 'remove' = next.has(id) ? 'remove' : 'add'
  if (action === 'add') next.add(id)
  else next.delete(id)
  return { selected: next, anchorId: id, anchorAction: action }
}

/** 切换整段发言（同一说话人的连续多句）选中状态；按住 Shift 时连选锚点与整段之间的全部句子 */
export function toggleTurnSelection(
  orderedIds: readonly number[],
  state: TrimSelection,
  turnIds: readonly number[],
  shiftKey: boolean
): TrimSelection {
  if (!turnIds.length) return state
  const indices = turnIds.map((id) => orderedIds.indexOf(id)).filter((i) => i >= 0)
  if (!indices.length) return state
  const firstIdx = Math.min(...indices)
  const lastIdx = Math.max(...indices)
  const next = new Set(state.selected)
  const anchorIdx = shiftKey && state.anchorId !== null ? orderedIds.indexOf(state.anchorId) : -1
  if (anchorIdx >= 0) {
    applyRange(orderedIds, next, Math.min(anchorIdx, firstIdx), Math.max(anchorIdx, lastIdx), state.anchorAction)
    const farId = anchorIdx > firstIdx ? orderedIds[firstIdx] : orderedIds[lastIdx]
    return { selected: next, anchorId: farId, anchorAction: state.anchorAction }
  }
  const allSelected = turnIds.every((id) => next.has(id))
  const action: 'add' | 'remove' = allSelected ? 'remove' : 'add'
  for (const id of turnIds) {
    if (action === 'add') next.add(id)
    else next.delete(id)
  }
  return { selected: next, anchorId: orderedIds[lastIdx], anchorAction: action }
}

/** 会议实时刷新或删除后，裁掉已不存在的句子 ID */
export function pruneTrimSelection(state: TrimSelection, orderedIds: readonly number[]): TrimSelection {
  const valid = new Set(orderedIds)
  const next = new Set<number>()
  for (const id of state.selected) if (valid.has(id)) next.add(id)
  const anchorId = state.anchorId !== null && valid.has(state.anchorId) ? state.anchorId : null
  return { selected: next, anchorId, anchorAction: state.anchorAction }
}
