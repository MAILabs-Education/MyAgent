import { useEffect, useRef } from 'react'

export type OrbitPhase = 'idle' | 'generating' | 'tool' | 'error'

type Point = { x: number; y: number; z: number; glyph: string }
type Glyph = { z: number; text: string; tone: number }

const shades = ['#57483e', '#826552', '#ae795a', '#e3a276', '#ffe1be']
const ringGlyphs = ['.', ':', '-', '+', '=', '*', 'O']
const planes = [[0.56, 0.39], [1.01, -0.5], [-0.67, -0.8]] as const

function rotate(x: number, y: number, z: number, pitch: number, yaw: number) {
  const pitchedY = y * Math.cos(pitch) - z * Math.sin(pitch)
  const pitchedZ = y * Math.sin(pitch) + z * Math.cos(pitch)
  return {
    x: x * Math.cos(yaw) + pitchedZ * Math.sin(yaw),
    y: pitchedY,
    z: -x * Math.sin(yaw) + pitchedZ * Math.cos(yaw),
  }
}

function buildPoints(phase: OrbitPhase) {
  const points: Point[] = []
  planes.forEach(([pitch, yaw], ring) => {
    const radius = [0.98, 0.81, 0.61][ring]
    for (let index = 0; index < 256; index += 1) {
      if (phase === 'error' && index % 64 < 19) continue
      const angle = 2 * Math.PI * index / 256
      for (const thickness of [-0.018, 0.018]) {
        const adjustedRadius = radius + thickness
        const localX = adjustedRadius * Math.cos(angle)
        const localY = adjustedRadius * Math.sin(angle)
        const point = rotate(localX, localY, 0.035 * Math.sin(2 * angle + ring), pitch, yaw)
        const glyphIndex = Math.floor((Math.sin(angle * 2 + ring) + 1) * 2.8)
        points.push({ ...point, glyph: ringGlyphs[glyphIndex] })
      }
    }
  })
  for (let longitude = 0; longitude < 64; longitude += 1) {
    for (let latitude = -6; latitude <= 6; latitude += 1) {
      const angle = 2 * Math.PI * longitude / 64
      const vertical = Math.PI * latitude / 13
      const radius = 0.16
      points.push({
        x: radius * Math.cos(vertical) * Math.cos(angle),
        y: radius * Math.sin(vertical),
        z: radius * Math.cos(vertical) * Math.sin(angle),
        glyph: longitude % 3 === 0 ? '@' : '#',
      })
    }
  }
  return points
}

export function OrbitCanvas({ phase }: { phase: OrbitPhase }) {
  const ref = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const canvas = ref.current
    const context = canvas?.getContext('2d')
    if (!canvas || !context) return

    const motion = window.matchMedia('(prefers-reduced-motion: reduce), (pointer: coarse)')
    const points = buildPoints(phase)
    let targetPitch = 0
    let targetYaw = 0
    let pitch = 0
    let yaw = 0
    let width = 0
    let height = 0
    let time = 0
    let lastFrame: number | null = null
    let frameId = 0
    const animated = phase === 'generating' || phase === 'tool'

    function draw() {
      if (!context || !width || !height) return

      context.clearRect(0, 0, width, height)
      const fontSize = width < 330 ? 9 : 10
      const cellWidth = fontSize * 0.61
      const cellHeight = fontSize * 1.07
      const columns = Math.min(87, Math.floor(width / cellWidth))
      const rows = Math.min(47, Math.floor(height / cellHeight))
      const glyphs = new Map<number, Glyph>()
      const radius = Math.min((columns - 5) * cellWidth, (rows - 4) * cellHeight) * 0.45
      const offsetX = (width - columns * cellWidth) / 2
      const offsetY = (height - rows * cellHeight) / 2
      const orientation = phase === 'tool' ? 0.17 : 0
      context.font = `500 ${fontSize}px "SFMono-Regular", Consolas, monospace`
      context.textAlign = 'center'
      context.textBaseline = 'middle'

      for (let row = 1; row < rows - 1; row += 1) {
        for (let column = 1; column < columns - 1; column += 1) {
          if ((column * 67 + row * 109 + column * row * 7) % 97 < 3) {
            context.fillStyle = '#514137'
            context.fillText('.', offsetX + (column + 0.5) * cellWidth, offsetY + (row + 0.5) * cellHeight)
          }
        }
      }

      for (const point of points) {
        const rotated = rotate(point.x, point.y, point.z, pitch + orientation, yaw + time)
        const zoom = 1 / (1 - rotated.z * 0.21)
        const column = Math.round((columns - 1) / 2 + rotated.x * radius * zoom / cellWidth)
        const row = Math.round((rows - 1) / 2 + rotated.y * radius * zoom / cellHeight)
        if (column < 0 || column >= columns || row < 0 || row >= rows) continue
        const index = row * columns + column
        if ((glyphs.get(index)?.z ?? -Infinity) > rotated.z) continue
        const core = point.glyph === '#' || point.glyph === '@'
        const tone = core ? 3 + Number(rotated.z > 0) : Math.max(0, Math.min(4, Math.floor((rotated.z + 0.9) * 3)))
        glyphs.set(index, { z: rotated.z, text: point.glyph, tone })
      }

      for (const [index, glyph] of glyphs) {
        const column = index % columns
        const row = Math.floor(index / columns)
        context.fillStyle = shades[glyph.tone]
        context.fillText(glyph.text, offsetX + (column + 0.5) * cellWidth, offsetY + (row + 0.5) * cellHeight)
      }
    }

    function requestDraw() {
      if (frameId || document.hidden) return
      frameId = window.requestAnimationFrame(update)
    }

    function update(now: number) {
      frameId = 0
      if (document.hidden) return
      if (lastFrame !== null && now - lastFrame < 1000 / 31) {
        requestDraw()
        return
      }

      const elapsed = lastFrame === null ? 0.034 : Math.min((now - lastFrame) / 1000, 0.08)
      lastFrame = now
      const blend = 1 - Math.exp(-elapsed * 10)
      pitch += (targetPitch - pitch) * blend
      yaw += (targetYaw - yaw) * blend
      const moving = Math.abs(targetPitch - pitch) + Math.abs(targetYaw - yaw) > 0.001
      if (!moving) {
        pitch = targetPitch
        yaw = targetYaw
      }
      if (animated) time += elapsed * 0.25
      draw()
      if (moving || animated) requestDraw()
      else lastFrame = null
    }

    function resetPointer() {
      targetPitch = 0
      targetYaw = 0
      if (!motion.matches) requestDraw()
    }

    function trackPointer(event: PointerEvent) {
      if (!canvas || motion.matches || event.pointerType !== 'mouse') return
      const bounds = canvas.getBoundingClientRect()
      const x = (event.clientX - bounds.left - bounds.width / 2) / Math.max(bounds.width * 1.2, 1)
      const y = (event.clientY - bounds.top - bounds.height / 2) / Math.max(bounds.height, 1)
      targetYaw = Math.max(-1, Math.min(1, x)) * 0.33
      targetPitch = Math.max(-1, Math.min(1, y)) * -0.26
      requestDraw()
    }

    function resetMotion() {
      window.cancelAnimationFrame(frameId)
      frameId = 0
      lastFrame = null
      targetPitch = 0
      targetYaw = 0
      pitch = 0
      yaw = 0
      time = 0
      draw()
      if (animated && !motion.matches) requestDraw()
    }

    function resize() {
      if (!canvas || !context) return
      const rect = canvas.getBoundingClientRect()
      const ratio = Math.min(2, window.devicePixelRatio || 1)
      width = rect.width
      height = rect.height
      canvas.width = Math.round(width * ratio)
      canvas.height = Math.round(height * ratio)
      context.setTransform(ratio, 0, 0, ratio, 0, 0)
      draw()
    }

    const observer = new ResizeObserver(resize)
    resize()
    observer.observe(canvas)
    motion.addEventListener('change', resetMotion)
    window.addEventListener('pointermove', trackPointer, { passive: true })
    document.documentElement.addEventListener('pointerleave', resetPointer)
    document.addEventListener('visibilitychange', resetMotion)
    if (animated && !motion.matches) requestDraw()

    return () => {
      observer.disconnect()
      motion.removeEventListener('change', resetMotion)
      window.removeEventListener('pointermove', trackPointer)
      document.documentElement.removeEventListener('pointerleave', resetPointer)
      document.removeEventListener('visibilitychange', resetMotion)
      window.cancelAnimationFrame(frameId)
    }
  }, [phase])

  return <canvas aria-hidden="true" className="orbit-canvas" data-testid="orbit-canvas" ref={ref} />
}
