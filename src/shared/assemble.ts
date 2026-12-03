import type { ContextHeaders, HeaderRecord, SurfaceNode, SystemPromptNode } from './types'

export interface Assembled {
  live: boolean
  header: HeaderRecord | null
  system: SystemPromptNode | null
  // Views assembled from a delta response may only carry the aggregate system row.
  systems?: SystemPromptNode[]
  nodes: SurfaceNode[]
  missingLive: number
  approximate: boolean
}

export interface AssembleSource {
  nodes: SurfaceNode[]
  archive: SurfaceNode[]
  systems?: SystemPromptNode[]
  droppedNodes?: number
  surfaceFloor?: number
  archiveFloor?: number
}

export function headerAt(headers: ContextHeaders | null, seq: number | null): HeaderRecord | null {
  if (headers === null || headers.headers.length === 0) return null
  if (seq === null) return headers.headers[headers.headers.length - 1]
  for (let i = headers.headers.length - 1; i >= 0; i--) {
    if (headers.headers[i].seq < seq) return headers.headers[i]
  }
  return null
}

export function systemAt(
  data: Pick<AssembleSource, 'systems'>,
  header: HeaderRecord | null,
  seq: number | null,
): SystemPromptNode | null {
  return systemSummaryOf(systemsAt(data, header, seq))
}

function systemsAt(
  data: Pick<AssembleSource, 'systems'>,
  header: HeaderRecord | null,
  seq: number | null,
): SystemPromptNode[] {
  const systems = data.systems
  if (systems !== undefined && systems.length > 0) {
    return systems.filter(node => node.tokens > 0 && (seq === null
      ? node.gone === undefined
      : node.seq < seq && (node.gone === undefined || node.gone > seq)))
      .sort((a, b) => a.seq - b.seq)
  }
  const tokens = header?.systemTokens
  return header !== null && tokens !== undefined && tokens > 0 && (seq === null || header.seq < seq)
    ? [{ seq: header.seq, time: header.time, tokens }]
    : []
}

export function systemSummaryOf(systems: readonly SystemPromptNode[]): SystemPromptNode | null {
  const anchor = systems.at(-1)
  return anchor === undefined ? null : {
    seq: anchor.seq, time: anchor.time, tokens: systems.reduce((sum, node) => sum + node.tokens, 0),
    seqs: systems.map(node => node.seq),
  }
}

export function assemble(data: AssembleSource, headers: ContextHeaders | null, seq: number | null): Assembled & { systems: SystemPromptNode[] } {
  const live = seq === null
  let nodes: SurfaceNode[]
  if (live) {
    nodes = data.nodes.slice()
  } else {
    const picked: SurfaceNode[] = []
    for (const n of data.nodes) {
      if (n.seq < seq) picked.push(n)
    }
    for (const n of data.archive) {
      if (n.seq < seq && n.gone !== undefined && n.gone > seq) picked.push(n)
    }
    nodes = picked
  }
  nodes.sort((a, b) => a.seq - b.seq)

  const droppedNodes = data.droppedNodes ?? 0
  let missingLive = 0
  if (droppedNodes > 0) {
    if (live || (data.surfaceFloor !== undefined && seq > data.surfaceFloor)) {
      missingLive = droppedNodes
    }
  }
  const approximate = !live
    && data.archiveFloor !== undefined
    && seq < data.archiveFloor

  const header = headerAt(headers, seq)
  const systems = systemsAt(data, header, seq)
  return { live, header, system: systemSummaryOf(systems), systems, nodes, missingLive, approximate }
}
