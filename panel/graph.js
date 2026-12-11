// Port của src/vs/workbench/contrib/scm/browser/scmHistory.ts (VS Code dd9b3dd, MIT,
// Copyright (c) Microsoft Corporation; xem NOTICE). Giữ nguyên thuật toán lane và hình vẽ;
// khác biệt duy nhất có chủ đích: commit gốc (không có parent) không còn làm đứt các lane khác.
// SVG được trả về dạng chuỗi để chạy được cả trong Node (test) lẫn panel.

export const SWIMLANE_HEIGHT = 22
export const SWIMLANE_WIDTH = 11
const SWIMLANE_CURVE_RADIUS = 5
const CIRCLE_RADIUS = 4
const CIRCLE_STROKE_WIDTH = 2

export const SCMIncomingHistoryItemId = 'scm-graph-incoming-changes'
export const SCMOutgoingHistoryItemId = 'scm-graph-outgoing-changes'

// Color id giống VS Code; panel map sang CSS variable bằng `cssColor`.
export const historyItemRefColor = 'scmGraph.historyItemRefColor'
export const historyItemRemoteRefColor = 'scmGraph.historyItemRemoteRefColor'
export const historyItemBaseRefColor = 'scmGraph.historyItemBaseRefColor'
export const colorRegistry = [
  'scmGraph.foreground1',
  'scmGraph.foreground2',
  'scmGraph.foreground3',
  'scmGraph.foreground4',
  'scmGraph.foreground5'
]

/** `scmGraph.foreground1` -> `var(--scmGraph-foreground1)`. */
export const cssColor = (id) => `var(--${id.replace('.', '-')})`

const rot = (a, b) => ((a % b) + b) % b
const clone = (node) => ({ ...node })

function getLabelColorIdentifier(historyItem, colorMap) {
  if (historyItem.id === SCMIncomingHistoryItemId) return historyItemRemoteRefColor
  if (historyItem.id === SCMOutgoingHistoryItemId) return historyItemRefColor
  for (const ref of historyItem.references ?? []) {
    const colorIdentifier = colorMap.get(ref.id)
    if (colorIdentifier !== undefined) return colorIdentifier
  }
  return undefined
}

function findLastIndex(nodes, id) {
  for (let i = nodes.length - 1; i >= 0; i--) if (nodes[i].id === id) return i
  return -1
}

// ---------- SVG ----------

const pathEl = (d, color, strokeWidth = 1) =>
  `<path fill="none" stroke-width="${strokeWidth}px" stroke-linecap="round" style="stroke:${cssColor(color)}" d="${d}"/>`
const circleEl = (index, radius, strokeWidth, color) =>
  `<circle cx="${SWIMLANE_WIDTH * (index + 1)}" cy="${SWIMLANE_WIDTH}" r="${radius}" style="stroke-width:${strokeWidth}px${color ? `;fill:${cssColor(color)}` : ''}"/>`
const dashedCircleEl = (index, strokeWidth, color) =>
  `<circle cx="${SWIMLANE_WIDTH * (index + 1)}" cy="${SWIMLANE_WIDTH}" r="${CIRCLE_RADIUS + 1}" style="stroke:${cssColor(color)};stroke-width:${strokeWidth}px;stroke-dasharray:4,2"/>`
const verticalLine = (x1, y1, y2, color, strokeWidth = 1) => pathEl(`M ${x1} ${y1} V ${y2}`, color, strokeWidth)

/** renderSCMHistoryItemGraph (H:125-276): SVG của một dòng commit. */
export function renderSCMHistoryItemGraph(historyItemViewModel) {
  const parts = []
  const { historyItem, inputSwimlanes, outputSwimlanes } = historyItemViewModel

  const inputIndex = inputSwimlanes.findIndex((node) => node.id === historyItem.id)
  const circleIndex = inputIndex !== -1 ? inputIndex : inputSwimlanes.length
  const circleColor = circleIndex < outputSwimlanes.length ? outputSwimlanes[circleIndex].color
    : circleIndex < inputSwimlanes.length ? inputSwimlanes[circleIndex].color : historyItemRefColor

  let outputSwimlaneIndex = 0
  for (let index = 0; index < inputSwimlanes.length; index++) {
    const color = inputSwimlanes[index].color
    if (inputSwimlanes[index].id === historyItem.id) {
      if (index !== circleIndex) {
        // Lane khác cũng chờ commit này: vẽ "/" rồi "-" nhập vào node
        parts.push(pathEl([
          `M ${SWIMLANE_WIDTH * (index + 1)} 0`,
          `A ${SWIMLANE_WIDTH} ${SWIMLANE_WIDTH} 0 0 1 ${SWIMLANE_WIDTH * index} ${SWIMLANE_WIDTH}`,
          `H ${SWIMLANE_WIDTH * (circleIndex + 1)}`
        ].join(' '), color))
      } else {
        outputSwimlaneIndex++
      }
    } else if (outputSwimlaneIndex < outputSwimlanes.length && inputSwimlanes[index].id === outputSwimlanes[outputSwimlaneIndex].id) {
      if (index === outputSwimlaneIndex) {
        parts.push(verticalLine(SWIMLANE_WIDTH * (index + 1), 0, SWIMLANE_HEIGHT, color))
      } else {
        // Lane dịch sang trái: | / - / |
        parts.push(pathEl([
          `M ${SWIMLANE_WIDTH * (index + 1)} 0`,
          'V 6',
          `A ${SWIMLANE_CURVE_RADIUS} ${SWIMLANE_CURVE_RADIUS} 0 0 1 ${(SWIMLANE_WIDTH * (index + 1)) - SWIMLANE_CURVE_RADIUS} ${SWIMLANE_HEIGHT / 2}`,
          `H ${(SWIMLANE_WIDTH * (outputSwimlaneIndex + 1)) + SWIMLANE_CURVE_RADIUS}`,
          `A ${SWIMLANE_CURVE_RADIUS} ${SWIMLANE_CURVE_RADIUS} 0 0 0 ${SWIMLANE_WIDTH * (outputSwimlaneIndex + 1)} ${(SWIMLANE_HEIGHT / 2) + SWIMLANE_CURVE_RADIUS}`,
          `V ${SWIMLANE_HEIGHT}`
        ].join(' '), color))
      }
      outputSwimlaneIndex++
    }
  }

  // Parent thứ 2 trở đi: "-\"
  for (let i = 1; i < historyItem.parentIds.length; i++) {
    const parentOutputIndex = findLastIndex(outputSwimlanes, historyItem.parentIds[i])
    if (parentOutputIndex === -1) continue
    parts.push(pathEl([
      `M ${SWIMLANE_WIDTH * parentOutputIndex} ${SWIMLANE_HEIGHT / 2}`,
      `A ${SWIMLANE_WIDTH} ${SWIMLANE_WIDTH} 0 0 1 ${SWIMLANE_WIDTH * (parentOutputIndex + 1)} ${SWIMLANE_HEIGHT}`,
      `M ${SWIMLANE_WIDTH * parentOutputIndex} ${SWIMLANE_HEIGHT / 2}`,
      `H ${SWIMLANE_WIDTH * (circleIndex + 1)} `
    ].join(' '), outputSwimlanes[parentOutputIndex].color))
  }

  if (inputIndex !== -1) parts.push(verticalLine(SWIMLANE_WIDTH * (circleIndex + 1), 0, SWIMLANE_HEIGHT / 2, inputSwimlanes[inputIndex].color))
  if (historyItem.parentIds.length > 0) parts.push(verticalLine(SWIMLANE_WIDTH * (circleIndex + 1), SWIMLANE_HEIGHT / 2, SWIMLANE_HEIGHT, circleColor))

  if (historyItemViewModel.kind === 'HEAD') {
    parts.push(circleEl(circleIndex, CIRCLE_RADIUS + 3, CIRCLE_STROKE_WIDTH, circleColor))
    parts.push(circleEl(circleIndex, CIRCLE_STROKE_WIDTH, CIRCLE_RADIUS))
  } else if (historyItemViewModel.kind === 'incoming-changes' || historyItemViewModel.kind === 'outgoing-changes') {
    parts.push(circleEl(circleIndex, CIRCLE_RADIUS + 3, CIRCLE_STROKE_WIDTH, circleColor))
    parts.push(circleEl(circleIndex, CIRCLE_RADIUS + 1, CIRCLE_STROKE_WIDTH + 1))
    parts.push(dashedCircleEl(circleIndex, CIRCLE_STROKE_WIDTH - 1, circleColor))
  } else if (historyItem.parentIds.length > 1) {
    parts.push(circleEl(circleIndex, CIRCLE_RADIUS + 2, CIRCLE_STROKE_WIDTH, circleColor))
    parts.push(circleEl(circleIndex, CIRCLE_RADIUS - 1, CIRCLE_STROKE_WIDTH, circleColor))
  } else {
    parts.push(circleEl(circleIndex, CIRCLE_RADIUS + 1, CIRCLE_STROKE_WIDTH, circleColor))
  }

  const width = SWIMLANE_WIDTH * (Math.max(inputSwimlanes.length, outputSwimlanes.length, 1) + 1)
  return `<svg class="graph" style="height:${SWIMLANE_HEIGHT}px;width:${width}px">${parts.join('')}</svg>`
}

/** renderSCMHistoryGraphPlaceholder (H:278-291): chỉ các lane dọc, cho dòng file và dòng Load More. */
export function renderSCMHistoryGraphPlaceholder(columns, highlightIndex) {
  const parts = columns.map((c, index) => verticalLine(SWIMLANE_WIDTH * (index + 1), 0, SWIMLANE_HEIGHT, c.color, index === highlightIndex ? 3 : 1))
  return `<svg class="graph" style="height:${SWIMLANE_HEIGHT}px;width:${SWIMLANE_WIDTH * (columns.length + 1)}px">${parts.join('')}</svg>`
}

// ---------- layout ----------

/** toISCMHistoryItemViewModelArray (H:293-408). */
export function toISCMHistoryItemViewModelArray(
  historyItems,
  colorMap = new Map(),
  currentHistoryItemRef,
  currentHistoryItemRemoteRef,
  currentHistoryItemBaseRef,
  addIncomingChanges,
  addOutgoingChanges,
  mergeBase
) {
  let colorIndex = -1
  const viewModels = []
  const byId = new Map(historyItems.map((h) => [h.id, h]))

  for (let index = 0; index < historyItems.length; index++) {
    const historyItem = historyItems[index]
    const kind = historyItem.id === currentHistoryItemRef?.revision ? 'HEAD' : 'node'
    const inputSwimlanes = (viewModels.at(-1)?.outputSwimlanes ?? []).map(clone)
    const outputSwimlanes = []
    let firstParentAdded = false

    // Sửa lỗi của VS Code (H:317): vòng copy lane nằm trong `if (parentIds.length > 0)`, nên commit gốc
    // làm đứt mọi lane đang đi qua. Ở đây vẫn copy các lane khác; chỉ lane của chính commit gốc kết thúc.
    for (const node of inputSwimlanes) {
      if (node.id === historyItem.id) {
        if (!firstParentAdded && historyItem.parentIds.length > 0) {
          outputSwimlanes.push({ id: historyItem.parentIds[0], color: getLabelColorIdentifier(historyItem, colorMap) ?? node.color })
          firstParentAdded = true
        }
        continue
      }
      outputSwimlanes.push(clone(node))
    }

    for (let i = firstParentAdded ? 1 : 0; i < historyItem.parentIds.length; i++) {
      let colorIdentifier
      if (i === 0) {
        colorIdentifier = getLabelColorIdentifier(historyItem, colorMap)
      } else {
        const historyItemParent = byId.get(historyItem.parentIds[i])
        colorIdentifier = historyItemParent ? getLabelColorIdentifier(historyItemParent, colorMap) : undefined
      }
      if (!colorIdentifier) {
        colorIndex = rot(colorIndex + 1, colorRegistry.length)
        colorIdentifier = colorRegistry[colorIndex]
      }
      outputSwimlanes.push({ id: historyItem.parentIds[i], color: colorIdentifier })
    }

    const references = (historyItem.references ?? []).map((ref) => {
      let color = colorMap.get(ref.id)
      if (colorMap.has(ref.id) && color === undefined) {
        const inputIndex = inputSwimlanes.findIndex((node) => node.id === historyItem.id)
        const circleIndex = inputIndex !== -1 ? inputIndex : inputSwimlanes.length
        color = circleIndex < outputSwimlanes.length ? outputSwimlanes[circleIndex].color
          : circleIndex < inputSwimlanes.length ? inputSwimlanes[circleIndex].color : historyItemRefColor
      }
      return { ...ref, color }
    })
    references.sort((a, b) => compareHistoryItemRefs(a, b, currentHistoryItemRef, currentHistoryItemRemoteRef, currentHistoryItemBaseRef))

    viewModels.push({ historyItem: { ...historyItem, references }, kind, inputSwimlanes, outputSwimlanes })
  }

  addIncomingOutgoingChangesHistoryItems(viewModels, currentHistoryItemRef, currentHistoryItemRemoteRef, addIncomingChanges, addOutgoingChanges, mergeBase)
  return viewModels
}

export function getHistoryItemIndex(historyItemViewModel) {
  const { historyItem, inputSwimlanes } = historyItemViewModel
  const inputIndex = inputSwimlanes.findIndex((node) => node.id === historyItem.id)
  return inputIndex !== -1 ? inputIndex : inputSwimlanes.length
}

/** H:421-531: chèn dòng Incoming/Outgoing Changes sau khi đã có layout. */
function addIncomingOutgoingChangesHistoryItems(viewModels, currentHistoryItemRef, currentHistoryItemRemoteRef, addIncomingChanges, addOutgoingChanges, mergeBase) {
  if (currentHistoryItemRef?.revision === currentHistoryItemRemoteRef?.revision || !mergeBase) return

  if (addIncomingChanges && currentHistoryItemRemoteRef && currentHistoryItemRemoteRef.revision !== mergeBase) {
    let beforeHistoryItemIndex = -1
    for (let i = viewModels.length - 1; i >= 0; i--) {
      if (viewModels[i].outputSwimlanes.some((node) => node.id === mergeBase)) { beforeHistoryItemIndex = i; break }
    }
    const afterHistoryItemIndex = viewModels.findIndex((vm) => vm.historyItem.id === mergeBase)

    if (beforeHistoryItemIndex !== -1 && afterHistoryItemIndex !== -1) {
      // Incoming đã được merge (vscode#276064): không hiện dòng Incoming Changes.
      const before = viewModels[beforeHistoryItemIndex]
      const incomingChangeMerged = before.historyItem.parentIds.length === 2 && before.historyItem.parentIds.includes(mergeBase)

      if (!incomingChangeMerged) {
        const retarget = (node) => (node.id === mergeBase && node.color === historyItemRemoteRefColor ? { ...node, id: SCMIncomingHistoryItemId } : node)
        viewModels[beforeHistoryItemIndex] = {
          ...before,
          inputSwimlanes: before.inputSwimlanes.map(retarget),
          outputSwimlanes: before.outputSwimlanes.map(retarget)
        }
        const inputSwimlanes = viewModels[beforeHistoryItemIndex].outputSwimlanes.map(clone)
        const outputSwimlanes = viewModels[afterHistoryItemIndex].inputSwimlanes.map(clone)
        const displayIdLength = viewModels[0].historyItem.displayId?.length ?? 0
        viewModels.splice(afterHistoryItemIndex, 0, {
          historyItem: {
            id: SCMIncomingHistoryItemId,
            displayId: '0'.repeat(displayIdLength),
            parentIds: [mergeBase],
            author: currentHistoryItemRemoteRef?.name,
            subject: 'Incoming Changes',
            message: ''
          },
          kind: 'incoming-changes',
          inputSwimlanes,
          outputSwimlanes
        })
      }
    }
  }

  if (addOutgoingChanges && currentHistoryItemRef?.revision && currentHistoryItemRef.revision !== mergeBase) {
    const currentHistoryItemRefIndex = viewModels.findIndex((vm) => vm.kind === 'HEAD' && vm.historyItem.id === currentHistoryItemRef.revision)
    if (currentHistoryItemRefIndex !== -1) {
      const inputSwimlanes = viewModels[currentHistoryItemRefIndex].inputSwimlanes.slice(0)
      const outputSwimlanes = inputSwimlanes.slice(0).concat({ id: currentHistoryItemRef.revision, color: historyItemRefColor })
      viewModels.splice(currentHistoryItemRefIndex, 0, {
        historyItem: {
          id: SCMOutgoingHistoryItemId,
          displayId: viewModels[0].historyItem.displayId ? '0'.repeat(viewModels[0].historyItem.displayId.length) : undefined,
          parentIds: [currentHistoryItemRef.revision],
          author: currentHistoryItemRef?.name,
          subject: 'Outgoing Changes',
          message: ''
        },
        kind: 'outgoing-changes',
        inputSwimlanes,
        outputSwimlanes
      })
      viewModels[currentHistoryItemRefIndex + 1].inputSwimlanes.push({ id: currentHistoryItemRef.revision, color: historyItemRefColor })
    }
  }
}

/** H:533-559: current < remote < base < có màu < còn lại. */
export function compareHistoryItemRefs(ref1, ref2, currentHistoryItemRef, currentHistoryItemRemoteRef, currentHistoryItemBaseRef) {
  const order = (ref) => {
    if (ref.id === currentHistoryItemRef?.id) return 1
    if (ref.id === currentHistoryItemRemoteRef?.id) return 2
    if (ref.id === currentHistoryItemBaseRef?.id) return 3
    if (ref.color !== undefined) return 4
    return 99
  }
  return order(ref1) - order(ref2)
}
