import { msg } from './messages'
import type { DependencyStatus } from '../../shared/types'
import { clearBinaryCache, resolveBinary } from './ffmpeg'
import { logi } from './logger'
import { listModels } from './ollama'
import { hasVision } from './vision'
import { hasWinOcr } from './winocr'
import { hasAppleTranslate } from './apple'
import { joinPath } from './paths'
import { getSettings } from './settings'

/** Teste funcional de escrita em disco — a "permissão" que importa: salvar .srt. */
async function checkDiskWrite(): Promise<DependencyStatus> {
  const tmpDir = process.env.TMPDIR ?? process.env.TEMP ?? '/tmp'
  const tmp = joinPath(tmpDir, 'legenda-perm-check.tmp')
  try {
    await Bun.write(tmp, 'ok')
    const back = await Bun.file(tmp).text()
    if (back !== 'ok') throw new Error(msg('depDiskMismatch'))
    return {
      name: msg('depDisk'),
      found: true,
      detail: msg('depDiskOk', { dir: tmpDir }),
      purpose: msg('depDiskFor')
    }
  } catch (err) {
    return {
      name: msg('depDisk'),
      found: false,
      detail: msg('depDiskFailed', { err: (err as Error).message }),
      purpose: msg('depDiskFor')
    }
  }
}

/**
 * Verifica as dependências externas por caminho absoluto (ffmpeg/ffprobe), via
 * HTTP (Ollama) e a capacidade de escrita. Não usa `which` — o PATH de um app
 * aberto pelo Finder é mínimo. O app não precisa de Accessibility.
 */
export async function checkDependencies(): Promise<DependencyStatus[]> {
  logi(msg('depChecking'))
  clearBinaryCache()

  const noFfmpeg = msg(process.platform === 'darwin' ? 'depNoFfmpegMac' : 'depNoFfmpeg')
  const ffprobe = await resolveBinary('ffprobe')
  const ffmpeg = await resolveBinary('ffmpeg')
  const tesseract = await resolveBinary('tesseract')
  const vision = await hasVision()
  const winOcr = await hasWinOcr()
  const appleTranslate = await hasAppleTranslate()

  const settings = await getSettings()
  const ollama = await listModels(settings.ollamaUrl)

  const disk = await checkDiskWrite()

  const azureConfigured = Boolean(settings.azureKey && settings.azureRegion)
  const azure: DependencyStatus = {
    name: 'Azure Translator',
    found: azureConfigured,
    detail: azureConfigured
      ? msg('depAzureOk', { region: settings.azureRegion })
      : msg('depNoAzure'),
    purpose: msg('depAzureFor')
  }

  return [
    {
      name: 'ffprobe',
      found: ffprobe !== null,
      detail: ffprobe ?? noFfmpeg,
      purpose: msg('depFfprobeFor')
    },
    {
      name: 'ffmpeg',
      found: ffmpeg !== null,
      detail: ffmpeg ?? noFfmpeg,
      purpose: msg('depFfmpegFor')
    },
    {
      name: 'Vision (macOS)',
      found: vision,
      detail: vision
        ? msg('depVisionOk')
        : process.platform === 'darwin'
          ? msg('depNeedsSwift')
          : msg('depOnlyMac'),
      purpose: msg('depOcrFor')
    },
    {
      name: 'Windows OCR',
      found: winOcr,
      detail: winOcr
        ? msg('depWinOcrOk')
        : process.platform === 'win32'
          ? msg('depUnavailable')
          : msg('depOnlyWindows'),
      purpose: msg('depOcrFor')
    },
    {
      name: 'Tesseract',
      found: tesseract !== null,
      detail: tesseract
        ? vision || winOcr
          ? msg('depFallback', { path: tesseract })
          : tesseract
        : msg('depNoTesseract'),
      purpose: msg('depOcrFor')
    },
    {
      name: 'Ollama',
      found: ollama.available,
      detail: ollama.available
        ? msg('depOllamaOk', { n: ollama.models.length, url: settings.ollamaUrl })
        : msg('depNoOllama', { url: settings.ollamaUrl }),
      purpose: msg('depOllamaFor')
    },
    {
      name: 'Apple Translation (macOS)',
      found: appleTranslate,
      detail: appleTranslate
        ? msg('depAppleOk')
        : process.platform === 'darwin'
          ? msg('depNeedsMac15')
          : msg('depOnlyMac'),
      purpose: msg('depAppleFor')
    },
    azure,
    disk
  ]
}
