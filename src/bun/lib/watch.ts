// Persistência do "continuar assistindo": um `.legendaai` (JSON) dentro de cada
// pasta selecionada, pra acompanhar a pasta se o drive for pra outra máquina.

import { msg } from './messages'
import type { WatchFiles } from '../../shared/watch'
import { WATCHED_FRACTION } from '../../shared/watch'
import { logw } from './logger'
import { joinPath } from './paths'

const FILE_NAME = '.legendaai'

let changeSink: ((folder: string, files: WatchFiles) => void) | null = null

/** Avisa a UI a cada gravação (progresso ao vivo, assistido, esquecido). */
export function setWatchSink(fn: (folder: string, files: WatchFiles) => void): void {
  changeSink = fn
}

export async function readWatch(folder: string): Promise<WatchFiles> {
  const path = joinPath(folder, FILE_NAME)
  const file = Bun.file(path)
  if (!(await file.exists())) return {}
  const text = await file.text()
  try {
    const data = JSON.parse(text) as { files?: WatchFiles }
    if (!data.files || typeof data.files !== 'object') throw new Error('no "files"')
    return data.files
  } catch (err) {
    // Guarda o original: a próxima gravação vai recriar o arquivo.
    logw(msg('progressUnreadable', { path, err: (err as Error).message, backup: `${FILE_NAME}.bak` }))
    await Bun.write(`${path}.bak`, text, { createPath: false }).catch(() => {})
    return {}
  }
}

// Uma alteração por vez: ler-alterar-gravar concorrente perderia dados.
let chain: Promise<unknown> = Promise.resolve()

function update(folder: string, change: (files: WatchFiles) => void): Promise<void> {
  const run = chain.then(async () => {
    const files = await readWatch(folder)
    change(files)
    const path = joinPath(folder, FILE_NAME)
    // Grava ao lado e renomeia: um drive arrancado no meio não trunca o arquivo.
    // createPath:false — se a pasta sumiu, falha em vez de recriá-la.
    const tmp = `${path}.tmp`
    const json = JSON.stringify({ version: 1, files }, null, 2)
    await Bun.write(tmp, json, { createPath: false })
    try {
      await Bun.$`mv -f ${tmp} ${path}`.quiet()
    } catch {
      // O shell do Bun falha se a pasta de trabalho do processo sumiu (o .app foi
      // trocado com ele aberto). Sem renomear, grava direto: melhor que perder.
      await Bun.write(path, json, { createPath: false })
    }
    changeSink?.(folder, files)
  })
  chain = run.catch(() => {})
  return run
}

/** Memoriza onde o vídeo está. Perto do fim, conta como assistido. */
export function saveProgress(
  folder: string,
  key: string,
  positionSec: number,
  durationSec: number
): Promise<void> {
  const done = durationSec > 0 && positionSec >= durationSec * WATCHED_FRACTION
  return update(folder, (files) => {
    files[key] = {
      positionSec: done ? 0 : Math.floor(positionSec),
      durationSec,
      // rever um episódio não apaga o fato de já ter sido assistido
      watched: done || (files[key]?.watched ?? false),
      updatedAt: new Date().toISOString()
    }
  })
}

/** "Marcar como assistido" à mão. Não conta como reprodução: o ponto em que a
 * lista parou continua sendo o do último vídeo tocado. */
export function markWatched(folder: string, key: string): Promise<void> {
  return update(folder, (files) => {
    files[key] = {
      positionSec: 0,
      durationSec: files[key]?.durationSec ?? 0,
      watched: true,
      updatedAt: files[key]?.updatedAt ?? ''
    }
  })
}

/** "Esquecer que já foi assistido": apaga tudo o que se sabe do vídeo. */
export function forgetWatched(folder: string, key: string): Promise<void> {
  return update(folder, (files) => {
    delete files[key]
  })
}
