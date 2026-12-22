// Prévia sem som dos cards: um servidor HTTP só local (127.0.0.1) que entrega
// um quadro do vídeo (poster) e um HLS em miniatura. O webview não toca MKV nem
// HEVC em MKV, então cada segmento é convertido na hora em que é pedido, por um
// ffmpeg próprio: nada roda (nem ocupa disco) enquanto ninguém dá play.
// Só atende vídeos registrados por `previewFor`, por um id aleatório: nenhum
// caminho do disco vem da URL.

import { msg } from './messages'
import { resolveBinary } from './ffmpeg'
import { logw } from './logger'
import type { PreviewInfo } from '../../shared/types'

const SEG = 6 // duração de cada segmento (s)
const WIDTH = 480 // o player tem ~220 px; o dobro cobre telas retina
const MAX_POSTERS = 2 // quadros extraídos ao mesmo tempo (poupa um HD externo)

const ids = new Map<string, string>() // caminho → id
const items = new Map<string, { path: string; durationSec: number }>() // id → vídeo
let port = 0

/** Registra o vídeo e devolve as URLs da prévia (null = sem ffmpeg ou ilegível). */
export async function previewFor(path: string): Promise<PreviewInfo | null> {
  let id = ids.get(path)
  if (!id) {
    const durationSec = await probeDuration(path)
    if (!durationSec) return null
    id = crypto.randomUUID()
    ids.set(path, id)
    items.set(id, { path, durationSec })
  }
  if (!port) port = startServer()
  const base = `http://127.0.0.1:${port}/${id}`
  return {
    poster: `${base}/poster.jpg`,
    stream: `${base}/index.m3u8`,
    durationSec: items.get(id)!.durationSec
  }
}

async function probeDuration(path: string): Promise<number> {
  const ffprobe = await resolveBinary('ffprobe')
  if (!ffprobe || !(await resolveBinary('ffmpeg'))) return 0
  const proc = Bun.spawn(
    [ffprobe, '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', path],
    { stdout: 'pipe', stderr: 'ignore' }
  )
  const sec = Number((await new Response(proc.stdout).text()).trim())
  return Number.isFinite(sec) && sec > 0 ? sec : 0
}

/** O começo costuma ser tela preta ou vinheta: a prévia parte de 10% do vídeo. */
function startOf(durationSec: number): number {
  return durationSec * 0.1
}

export function playlist(durationSec: number): string {
  let out = '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-PLAYLIST-TYPE:VOD\n'
  out += `#EXT-X-TARGETDURATION:${SEG}\n#EXT-X-MEDIA-SEQUENCE:0\n`
  out += `#EXT-X-START:TIME-OFFSET=${startOf(durationSec).toFixed(3)}\n`
  for (let i = 0; i * SEG < durationSec; i++) {
    out += `#EXTINF:${Math.min(SEG, durationSec - i * SEG).toFixed(3)},\nseg${i}.ts\n`
  }
  return out + '#EXT-X-ENDLIST\n'
}

/** Roda o ffmpeg e devolve a saída (null = falhou ou o pedido foi abandonado). */
async function convert(
  path: string,
  atSec: number,
  output: string[],
  signal: AbortSignal
): Promise<ArrayBuffer | null> {
  const ffmpeg = await resolveBinary('ffmpeg')
  if (!ffmpeg || signal.aborted) return null
  const proc = Bun.spawn(
    [
      ffmpeg,
      '-hide_banner',
      '-loglevel',
      'error',
      ...(process.platform === 'darwin' ? ['-hwaccel', 'videotoolbox'] : []),
      '-ss',
      atSec.toFixed(3),
      '-i',
      path,
      '-map',
      '0:v:0',
      '-vf',
      `scale=${WIDTH}:-2`,
      ...output,
      'pipe:1'
    ],
    { stdout: 'pipe', stderr: 'pipe', signal, killSignal: 'SIGKILL' }
  )
  const [bytes, err] = await Promise.all([
    new Response(proc.stdout).arrayBuffer(),
    new Response(proc.stderr).text()
  ])
  if (signal.aborted) return null
  if ((await proc.exited) === 0 && bytes.byteLength > 0) return bytes
  logw(msg('previewFailed', { path, err: err.trim().split('\n').at(-1) ?? '' }))
  return null
}

let postersRunning = 0
const postersWaiting: Array<() => void> = []

async function poster(path: string, atSec: number, signal: AbortSignal): Promise<ArrayBuffer | null> {
  if (postersRunning >= MAX_POSTERS) await new Promise<void>((go) => postersWaiting.push(go))
  else postersRunning++
  try {
    return await convert(path, atSec, ['-frames:v', '1', '-q:v', '4', '-f', 'mjpeg'], signal)
  } finally {
    // Passa a vaga adiante, ou a libera se ninguém espera.
    const next = postersWaiting.shift()
    if (next) next()
    else postersRunning--
  }
}

function segment(path: string, n: number, signal: AbortSignal): Promise<ArrayBuffer | null> {
  const at = n * SEG
  return convert(
    path,
    at,
    [
      ...['-t', String(SEG), '-an', '-sn'],
      ...['-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '26', '-pix_fmt', 'yuv420p'],
      // Cada segmento sai de um ffmpeg diferente: o tempo precisa ser o do vídeo.
      ...['-output_ts_offset', String(at), '-muxdelay', '0', '-muxpreload', '0', '-f', 'mpegts']
    ],
    signal
  )
}

function startServer(): number {
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    idleTimeout: 0, // um HD externo pode levar segundos para acordar
    async fetch(req) {
      const [, id = '', file = ''] = new URL(req.url).pathname.split('/')
      const item = items.get(id)
      if (!item) return new Response(null, { status: 404 })
      if (file === 'index.m3u8') return reply(playlist(item.durationSec), 'application/vnd.apple.mpegurl')
      if (file === 'poster.jpg') {
        return reply(await poster(item.path, startOf(item.durationSec), req.signal), 'image/jpeg')
      }
      const n = Number(/^seg(\d+)\.ts$/.exec(file)?.[1] ?? NaN)
      if (!(n * SEG < item.durationSec)) return new Response(null, { status: 404 })
      return reply(await segment(item.path, n, req.signal), 'video/mp2t')
    }
  })
  return server.port!
}

function reply(body: string | ArrayBuffer | null, type: string): Response {
  if (body === null) return new Response(null, { status: 500 })
  return new Response(body, { headers: { 'Content-Type': type, 'Cache-Control': 'max-age=3600' } })
}
