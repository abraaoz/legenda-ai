import Electrobun, { ApplicationMenu, BrowserView, BrowserWindow, Updater, Utils } from 'electrobun/bun'
import { translate, type TKey } from '../shared/i18n'
import { version } from '../shared/version'
import type { LegendaRPC } from '../shared/rpc'
import type { AppSettings, CastPlaybackStatus, LogEntry } from '../shared/types'
import type { WatchFiles } from '../shared/watch'
import { castControl, castDiscover, castShutdown, castStart, castStartQueue, setCastStatusSink } from './lib/cast/manager'
import { checkDependencies } from './lib/dependencies'
import { findExternalSubtitles, listVideosInFolder } from './lib/files'
import { extractEmbedded } from './lib/ffmpeg'
import { saveFileDialog } from './lib/savedialog'
import { getLogBuffer, loge, logi, setLogSink } from './lib/logger'
import { ocrImageToSrt } from './lib/ocr'
import { forgetWatched, markWatched, readWatch, setWatchSink } from './lib/watch'
import { listModels } from './lib/ollama'
import { msg, setMessageLanguage } from './lib/messages'
import { previewFor } from './lib/preview'
import {
  analyzeVideo,
  downloadSubtitle,
  searchSubtitles,
  validateApiKey
} from './lib/opensubtitles'
import { azureValidate } from './lib/azure'
import { getSettings, saveSettings } from './lib/settings'
import {
  aiTranslateEmbedded,
  aiTranslateSrtFile,
  createAppleTranslator,
  createAzureTranslator,
  createOllamaTranslator,
  getTranslationStatus
} from './lib/translate'

let mainWindow: BrowserWindow | undefined

// O proxy .send existe em runtime (createRPC), mas não no tipo público exposto.
type ProgressMsg = { path: string; done: number; total: number; phase: 'ocr' | 'translate' }
type MessageSender = {
  send: {
    translateProgress: (p: ProgressMsg) => void
    log: (e: LogEntry) => void
    castStatus: (s: CastPlaybackStatus) => void
    watchChanged: (w: { folder: string; files: WatchFiles }) => void
  }
}
function messenger(): MessageSender['send'] | undefined {
  return (mainWindow?.webview?.rpc as unknown as MessageSender | undefined)?.send
}
function sendProgress(p: ProgressMsg): void {
  messenger()?.translateProgress(p)
}

const VIDEO_TYPES = 'mp4,mkv,avi,mov,m4v,wmv,flv,webm,mpg,mpeg,ts'

// Traduções em andamento, para permitir cancelamento (por caminho do vídeo).
const activeTranslations = new Map<string, AbortController>()

/** Escolhe o motor de tradução conforme as settings (Apple precisa do idioma de origem). */
async function pickTranslator(s: AppSettings, sourceLanguage: string) {
  return s.translationProvider === 'apple'
    ? await createAppleTranslator(sourceLanguage, s.language)
    : s.translationProvider === 'azure'
      ? createAzureTranslator(
          { key: s.azureKey, region: s.azureRegion, endpoint: s.azureEndpoint },
          s.language
        )
      : createOllamaTranslator(s.ollamaUrl, s.ollamaModel, s.language)
}

/** Loga início/fim/erro de cada chamada RPC (backend verboso). */
function logged<A, R>(name: string, fn: (arg: A) => R | Promise<R>): (arg: A) => Promise<R> {
  return async (arg: A) => {
    const argStr = arg && typeof arg === 'object' ? JSON.stringify(arg) : ''
    logi(`▶ ${name}${argStr ? ` ${argStr}` : ''}`)
    try {
      const result = await fn(arg)
      const preview = Array.isArray(result)
        ? msg('items', { n: result.length })
        : typeof result === 'object'
          ? JSON.stringify(result).slice(0, 200)
          : String(result)
      logi(`✔ ${name} → ${preview}`)
      return result
    } catch (err) {
      loge(`✘ ${name}: ${(err as Error).message}`)
      throw err
    }
  }
}

// Handlers de RPC: a UI (webview) chama estas funções que rodam no Bun,
// com acesso total ao disco, rede e diálogos nativos.
const rpc = BrowserView.defineRPC<LegendaRPC>({
  maxRequestTime: 3_600_000, // tradução local (Modo AI) pode levar minutos
  handlers: {
    requests: {
      selectVideos: logged('selectVideos', async () => {
        const paths = await Utils.openFileDialog({
          allowedFileTypes: VIDEO_TYPES,
          canChooseFiles: true,
          canChooseDirectory: false,
          allowsMultipleSelection: true
        })
        return paths.filter((p) => p.length > 0)
      }),
      selectFolder: logged('selectFolder', async () => {
        const dirs = await Utils.openFileDialog({
          canChooseFiles: false,
          canChooseDirectory: true,
          allowsMultipleSelection: false
        })
        const dir = dirs.filter((p) => p.length > 0)[0] ?? ''
        return { dir, videos: dir ? await listVideosInFolder(dir) : [] }
      }),
      listVideosInFolder: logged('listVideosInFolder', async ({ dir }) => {
        // Pasta inacessível (drive ejetado/desmontado) → ok:false, pra o refresh
        // NÃO interpretar como "todos os vídeos foram removidos".
        const reachable = (await Bun.$`test -d ${dir}`.quiet().nothrow()).exitCode === 0
        if (!reachable) return { ok: false, videos: [] }
        return { ok: true, videos: await listVideosInFolder(dir) }
      }),
      pathExists: logged('pathExists', ({ path }) => Bun.file(path).exists()),
      previewFor: ({ path }) => previewFor(path), // sem log: uma linha por card
      analyzeVideo: logged('analyzeVideo', ({ path }) => analyzeVideo(path)),
      searchSubtitles: logged('searchSubtitles', async ({ video, language }) => {
        const { apiKey } = await getSettings()
        return searchSubtitles(apiKey, video, language)
      }),
      downloadSubtitle: logged('downloadSubtitle', async ({ video, result }) => {
        const { apiKey } = await getSettings()
        return downloadSubtitle(apiKey, video, result)
      }),
      getSettings: logged('getSettings', () => getSettings()),
      saveSettings: logged('saveSettings', (settings) => applySettings(settings)),
      exportSettings: logged('exportSettings', async () => {
        const savedPath = await saveFileDialog('legenda-ai-settings.json', msg('exportTitle'))
        if (!savedPath) return { savedPath: '' }
        await Bun.write(savedPath, JSON.stringify(await getSettings(), null, 2))
        return { savedPath }
      }),
      importSettings: logged('importSettings', async () => {
        const files = await Utils.openFileDialog({
          allowedFileTypes: 'json',
          canChooseFiles: true,
          canChooseDirectory: false,
          allowsMultipleSelection: false
        })
        const file = files.filter((p) => p.length > 0)[0]
        if (!file) return getSettings()
        const parsed = JSON.parse(await Bun.file(file).text()) as Partial<AppSettings>
        return applySettings({ ...(await getSettings()), ...parsed })
      }),
      validateApiKey: logged('validateApiKey', ({ apiKey }) => validateApiKey(apiKey)),
      extractEmbedded: logged('extractEmbedded', ({ path, index, language, isText }) =>
        extractEmbedded(path, index, language, isText)
      ),
      listExternalSubtitles: logged('listExternalSubtitles', ({ path }) =>
        findExternalSubtitles(path)
      ),
      openExternal: logged('openExternal', ({ url }) => Utils.openExternal(url)),
      readClipboard: () => Utils.clipboardReadText() ?? '',
      listAiModels: logged('listAiModels', async () => {
        const { ollamaUrl } = await getSettings()
        return listModels(ollamaUrl)
      }),
      checkDependencies: logged('checkDependencies', () => checkDependencies()),
      getLogBuffer: () => getLogBuffer(),
      castDiscover: logged('castDiscover', () => castDiscover()),
      castStart: logged('castStart', async (args) => {
        await castStart(args)
        return true
      }),
      castStartQueue: logged('castStartQueue', async ({ items }) => {
        await castStartQueue(items)
        return true
      }),
      castControl: logged('castControl', async ({ action, seconds }) => {
        await castControl(action, seconds)
        return true
      }),
      readWatch: logged('readWatch', ({ folder }) => readWatch(folder)),
      setWatched: logged('setWatched', async ({ folder, key, watched }) => {
        await (watched ? markWatched(folder, key) : forgetWatched(folder, key))
        return true
      }),
      aiTranslateEmbedded: logged(
        'aiTranslateEmbedded',
        async ({ path, index, sourceLanguage, isText }) => {
          const s = await getSettings()
          const translator = await pickTranslator(s, sourceLanguage)
          logi(msg(isText ? 'engine' : 'engineOcr', { engine: s.translationProvider }))
          const controller = new AbortController()
          activeTranslations.set(path, controller)
          try {
            return await aiTranslateEmbedded(
              { path, index, sourceLanguage, targetCode: s.language, isText },
              translator,
              (done, total) => sendProgress({ path, done, total, phase: 'translate' }),
              (done, total) => sendProgress({ path, done, total, phase: 'ocr' }),
              controller.signal
            )
          } finally {
            activeTranslations.delete(path)
          }
        }
      ),
      ocrExtractEmbedded: logged('ocrExtractEmbedded', async ({ path, index, language }) => {
        // OCR-only: produz o .srt no idioma da faixa, sem traduzir.
        const controller = new AbortController()
        activeTranslations.set(path, controller)
        try {
          const savedPath = await ocrImageToSrt(
            path,
            index,
            language,
            (done, total) => sendProgress({ path, done, total, phase: 'ocr' }),
            controller.signal
          )
          return { savedPath }
        } finally {
          activeTranslations.delete(path)
        }
      }),
      aiTranslateSrt: logged('aiTranslateSrt', async ({ videoPath, srtPath, sourceLanguage }) => {
        const s = await getSettings()
        const translator = await pickTranslator(s, sourceLanguage)
        logi(msg('translatingSrt', { engine: s.translationProvider }))
        const controller = new AbortController()
        activeTranslations.set(videoPath, controller)
        try {
          return await aiTranslateSrtFile(
            { videoPath, srtPath, targetCode: s.language },
            translator,
            (done, total) => sendProgress({ path: videoPath, done, total, phase: 'translate' }),
            controller.signal
          )
        } finally {
          activeTranslations.delete(videoPath)
        }
      }),
      validateAzure: logged('validateAzure', async () => {
        const { azureKey, azureRegion, azureEndpoint } = await getSettings()
        return azureValidate({ key: azureKey, region: azureRegion, endpoint: azureEndpoint })
      }),
      translationStatus: logged('translationStatus', async ({ path, index, sourceLanguage }) => {
        const { language } = await getSettings()
        return getTranslationStatus(path, index, sourceLanguage, language)
      }),
      cancelTranslate: logged('cancelTranslate', ({ path }) => {
        const controller = activeTranslations.get(path)
        if (!controller) return false
        controller.abort()
        return true
      })
    }
  }
})

mainWindow = new BrowserWindow({
  title: 'Legenda AI pra mim',
  url: 'views://mainview/index.html',
  frame: { width: 1400, height: 820, x: 120, y: 100 },
  titleBarStyle: 'hiddenInset',
  rpc
})

// Menu nativo — sem ele, atalhos de edição (Cmd+V/C/X/A) não são roteados no macOS.
// Segue o idioma da interface; é refeito quando as configurações mudam.
function setMenu(lang: string): void {
  const app = 'Legenda AI pra mim'
  const t = (key: TKey): string => translate(lang, key, { app })
  ApplicationMenu.setApplicationMenu([
    {
      label: app,
      submenu: [
        { label: t('menuAbout'), role: 'about' },
        { label: t('menuCheckUpdates'), action: 'check-for-updates' },
        { type: 'separator' },
        { label: t('menuHide'), role: 'hide', accelerator: 'CmdOrCtrl+H' },
        { label: t('menuHideOthers'), role: 'hideOthers' },
        { label: t('menuShowAll'), role: 'showAll' },
        { type: 'separator' },
        { label: t('menuQuit'), role: 'quit', accelerator: 'CmdOrCtrl+Q' }
      ]
    },
    {
      label: t('menuEdit'),
      submenu: [
        { label: t('menuUndo'), role: 'undo', accelerator: 'CmdOrCtrl+Z' },
        { label: t('menuRedo'), role: 'redo', accelerator: 'CmdOrCtrl+Shift+Z' },
        { type: 'separator' },
        { label: t('menuCut'), role: 'cut', accelerator: 'CmdOrCtrl+X' },
        { label: t('menuCopy'), role: 'copy', accelerator: 'CmdOrCtrl+C' },
        { label: t('menuPaste'), role: 'paste', accelerator: 'CmdOrCtrl+V' },
        { label: t('menuSelectAll'), role: 'selectAll', accelerator: 'CmdOrCtrl+A' }
      ]
    }
  ])
}

/** Idioma da interface no que vem do backend: menu, log, erros e diálogos. */
function setLanguage(lang: string): void {
  setMessageLanguage(lang)
  setMenu(lang)
}
setLanguage((await getSettings()).uiLanguage)

/** Grava as configurações e passa a usar o idioma escolhido. */
async function applySettings(settings: AppSettings): Promise<AppSettings> {
  const saved = await saveSettings(settings)
  setLanguage(saved.uiLanguage)
  return saved
}

// A partir daqui, todo log() do backend também vai para a coluna de Log na UI.
setLogSink((entry) => messenger()?.log(entry))

// Estado de reprodução na TV (Chromecast) → empurra pra UI.
setCastStatusSink((s) => messenger()?.castStatus(s))
// "Continuar assistindo": cada gravação do .legendaai → atualiza os cards.
setWatchSink((folder, files) => messenger()?.watchChanged({ folder, files }))

// Auto-update (Electrobun): o menu "Buscar atualizações…" checa o release mais
// novo no GitHub (release.baseUrl), baixa e aplica reiniciando. Cada mudança de
// status vai para a coluna de Log. Em builds "dev" o Updater ignora (canal dev).
Updater.onStatusChange((entry) => logi(`[update] ${entry.status}: ${entry.message}`))

// Ao fechar (Cmd+Q, última janela, atualização), um ffmpeg em andamento
// sobreviveria ao app. O evento é síncrono: adiamos o fechamento, encerramos a
// sessão da TV e só então fechamos de vez.
let shutdown: 'no' | 'running' | 'done' = 'no'
Electrobun.events.on('before-quit', (event: { response?: { allow: boolean } }) => {
  if (shutdown === 'done') return
  event.response = { allow: false }
  if (shutdown === 'running') return
  shutdown = 'running'
  // A janela pode já ter sido fechada: não há mais para quem enviar.
  setLogSink(() => {})
  setCastStatusSink(() => {})
  setWatchSink(() => {})
  void castShutdown().finally(() => {
    shutdown = 'done'
    Utils.quit()
  })
})

let updateChecking = false
async function checkForUpdates(): Promise<void> {
  if (updateChecking) return
  updateChecking = true
  try {
    logi(msg('updateChecking'))
    const info = await Updater.checkForUpdate()
    if (!info.updateAvailable) {
      logi(msg('updateNone', { version }))
      return
    }
    logi(msg('updateFound', { version: info.version }))
    await Updater.downloadUpdate()
    logi(msg('updateReady'))
    await Updater.applyUpdate()
  } catch (err) {
    loge(msg('updateFailed', { err: (err as Error).message }))
  } finally {
    updateChecking = false
  }
}

ApplicationMenu.on('application-menu-clicked', (event) => {
  const action = (event as { data?: { action?: string } })?.data?.action
  if (action === 'check-for-updates') void checkForUpdates()
})

logi(msg('appStarted'))
