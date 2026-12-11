/** 角手柄几何：渲染与手势共用的唯一真源。 */
export const HANDLE_SIZE = 10

export type ResizeCorner = 'nw' | 'ne' | 'sw' | 'se'
export const CORNERS: ResizeCorner[] = ['nw', 'ne', 'sw', 'se']

export function cornerStyle(
  corner: ResizeCorner,
  frame: { x: number; y: number; width: number; height: number },
): { left: number; top: number; cursor: string } {
  const half = HANDLE_SIZE / 2
  switch (corner) {
    case 'nw': return { left: frame.x - half, top: frame.y - half, cursor: 'nwse-resize' }
    case 'ne': return { left: frame.x + frame.width - half, top: frame.y - half, cursor: 'nesw-resize' }
    case 'sw': return { left: frame.x - half, top: frame.y + frame.height - half, cursor: 'nesw-resize' }
    default: return { left: frame.x + frame.width - half, top: frame.y + frame.height - half, cursor: 'nwse-resize' }
  }
}
