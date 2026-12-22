// "Continuar assistindo": formato do `.legendaai` (um por pasta selecionada) e
// as regras puras usadas pelos dois lados (Bun grava, UI lê).

export interface WatchEntry {
  /** Onde parou, em segundos (0 = do início). */
  positionSec: number
  durationSec: number
  /** Já foi assistido até o fim ao menos uma vez. */
  watched: boolean
  /** ISO 8601 da última reprodução — a mais recente é onde a lista parou.
   * '' = marcado à mão, sem nunca ter sido tocado pelo app. */
  updatedAt: string
}

/** Chave = caminho relativo à pasta, sempre com "/". */
export type WatchFiles = Record<string, WatchEntry>

/** A partir desta fração do vídeo ele conta como assistido (créditos finais). */
export const WATCHED_FRACTION = 0.95

function trimSlash(p: string): string {
  return p.replace(/[\\/]+$/, '')
}

/** Chave do vídeo dentro da pasta, ou null se ele não está nela. NFC porque o
 * mesmo nome acentuado pode vir decomposto, dependendo do sistema de arquivos. */
export function watchKey(folder: string, path: string): string | null {
  const root = trimSlash(folder)
  if (!path.startsWith(`${root}/`) && !path.startsWith(`${root}\\`)) return null
  return path
    .slice(root.length + 1)
    .replace(/\\/g, '/')
    .normalize('NFC')
}

/** Pasta selecionada que contém o vídeo (a mais específica, se aninhadas). */
export function watchFolderOf(folders: string[], path: string): string | undefined {
  return folders
    .filter((f) => watchKey(f, path) !== null)
    .sort((a, b) => b.length - a.length)[0]
}

/**
 * De onde a lista continua: o último vídeo tocado, se ficou pela metade; senão
 * o próximo não assistido depois dele (ou, não havendo, o primeiro da lista que
 * falta assistir). -1 = nada a continuar.
 */
export function continueIndex(entries: Array<WatchEntry | undefined>): number {
  let last = -1
  entries.forEach((e, i) => {
    if (e && (last < 0 || e.updatedAt > entries[last]!.updatedAt)) last = i
  })
  if (last < 0) return -1
  if (entries[last]!.positionSec > 0 || !entries[last]!.watched) return last
  const next = entries.findIndex((e, i) => i > last && !e?.watched)
  return next >= 0 ? next : entries.findIndex((e) => !e?.watched)
}
