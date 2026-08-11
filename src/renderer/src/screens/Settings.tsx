import { useEffect, useState } from 'react'
import { FolderOpen, RefreshCw, Loader2, FileText } from 'lucide-react'
import { Button } from '@components/ui/button'
import { useSettings } from '../stores/useSettings'
import { LANGUAGES, applyLanguage } from '../lib/i18n'
import type { BinaryStatus, SettingsData } from '../../../shared/ipc'

function Card({ title, children }: { title: string; children: React.ReactNode }): React.JSX.Element {
  return (
    <section className="rounded-lg border border-border bg-card p-4">
      <h2 className="mb-3 text-sm font-semibold">{title}</h2>
      <div className="flex flex-col gap-3">{children}</div>
    </section>
  )
}

function Row({
  label,
  hint,
  children
}: {
  label: string
  hint?: string
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <div className="flex items-center justify-between gap-4">
      <div className="min-w-0">
        <div className="text-sm">{label}</div>
        {hint && <div className="text-xs text-muted-foreground">{hint}</div>}
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  )
}

const numberInput =
  'no-drag w-24 rounded-md border border-border bg-background px-2 py-1 text-sm outline-none'
const textInput =
  'no-drag w-64 rounded-md border border-border bg-background px-2 py-1 text-sm outline-none'
const selectInput = 'no-drag rounded-md border border-border bg-background px-2 py-1 text-sm outline-none'

/**
 * Champ texte tamponné localement, validé à la sortie du champ.
 *
 * POURQUOI : les réglages sont maintenant contrôlés dans le process main (V2).
 * Un champ piloté directement par `data` renvoyait CHAQUE frappe : « socks5:/ »
 * ou un modèle de nom amputé de « %(ext)s » étaient refusés en cours de saisie,
 * et la valeur repartait en arrière — impossible de taper quoi que ce soit. On
 * saisit librement, on n'enregistre qu'au blur (ou à Entrée), et l'affichage
 * revient à la valeur retenue par le main si elle a été refusée.
 */
function TextSetting({
  value,
  placeholder,
  onCommit
}: {
  value: string
  placeholder?: string
  onCommit: (v: string) => Promise<string>
}): React.JSX.Element {
  const [local, setLocal] = useState(value)
  useEffect(() => setLocal(value), [value])
  return (
    <input
      className={textInput}
      placeholder={placeholder}
      value={local}
      onChange={(e) => setLocal(e.target.value)}
      onBlur={() => onCommit(local).then(setLocal, () => setLocal(value))}
      onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
    />
  )
}

export function Settings(): React.JSX.Element {
  const { data, load, update } = useSettings()
  const [bins, setBins] = useState<BinaryStatus[]>([])
  const [updating, setUpdating] = useState(false)
  const [appUpdate, setAppUpdate] = useState<string>('')

  const checkAppUpdate = async (): Promise<void> => {
    setAppUpdate('Vérification…')
    const s = (await window.downloady.updates.check()) as {
      status: string
      version: string | null
      message: string | null
    }
    if (s.status === 'available') setAppUpdate(`Mise à jour disponible : v${s.version}`)
    else if (s.status === 'none') setAppUpdate('Downloady est à jour.')
    else setAppUpdate(s.message ?? 'Aucune mise à jour')
  }

  useEffect(() => {
    if (!data) load()
    window.downloady.binaries.status().then(setBins)
  }, [data, load])

  if (!data) {
    return (
      <div className="flex justify-center pt-16">
        <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
      </div>
    )
  }

  const set = <K extends keyof SettingsData>(key: K, value: SettingsData[K]): void => {
    update({ [key]: value } as Partial<SettingsData>)
  }

  /** Variante pour les champs texte : rend la valeur finalement retenue par le main. */
  const commit = async (key: 'filenameTemplate' | 'proxy', value: string): Promise<string> => {
    const applied = await update({ [key]: value } as Partial<SettingsData>)
    return applied[key]
  }

  const pickDir = async (): Promise<void> => {
    const dir = await window.downloady.system.pickDirectory()
    if (dir) set('downloadDir', dir)
  }

  const updateYtdlp = async (): Promise<void> => {
    setUpdating(true)
    try {
      await window.downloady.binaries.updateYtdlp()
      setBins(await window.downloady.binaries.status())
    } finally {
      setUpdating(false)
    }
  }

  const ytdlp = bins.find((b) => b.name === 'yt-dlp')
  const ffmpeg = bins.find((b) => b.name === 'ffmpeg')
  const ffprobe = bins.find((b) => b.name === 'ffprobe')
  const deno = bins.find((b) => b.name === 'deno')

  return (
    <div className="mx-auto grid max-w-3xl gap-4">
      <h1 className="text-2xl font-semibold">Paramètres</h1>

      <Card title="Général">
        <Row label="Langue">
          <select
            className={selectInput}
            value={data.language}
            onChange={(e) => {
              set('language', e.target.value)
              applyLanguage(e.target.value)
            }}
          >
            {LANGUAGES.map((l) => (
              <option key={l.code} value={l.code}>
                {l.label}
              </option>
            ))}
          </select>
        </Row>
        <Row label="Thème">
          <select
            className={selectInput}
            value={data.theme}
            onChange={(e) => {
              const theme = e.target.value as SettingsData['theme']
              set('theme', theme)
              const dark =
                theme === 'dark' ||
                (theme === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches)
              document.documentElement.classList.toggle('dark', dark)
            }}
          >
            <option value="system">Système</option>
            <option value="light">Clair</option>
            <option value="dark">Sombre</option>
          </select>
        </Row>
      </Card>

      <Card title="Fichiers & dossiers">
        <Row label="Dossier de sortie" hint={data.downloadDir ?? 'Téléchargements/Downloady (défaut)'}>
          <Button variant="outline" size="sm" onClick={pickDir}>
            <FolderOpen className="h-4 w-4" /> Choisir
          </Button>
        </Row>
        <Row label="Modèle de nom de fichier" hint="Doit contenir %(ext)s (extension du fichier)">
          <TextSetting
            value={data.filenameTemplate}
            onCommit={(v) => commit('filenameTemplate', v)}
          />
        </Row>
      </Card>

      <Card title="Format de sortie">
        <Row
          label="Profil"
          hint="« Compatible montage » impose H.264 + AAC (MP4) et réencode l’audio : importable dans Sony Vegas et Audacity."
        >
          <select
            className={selectInput}
            value={data.mediaProfile}
            onChange={(e) => set('mediaProfile', e.target.value as SettingsData['mediaProfile'])}
          >
            <option value="compatible">Compatible montage (H.264 + AAC)</option>
            <option value="max">Qualité maximale (AV1/VP9 + Opus)</option>
          </select>
        </Row>
        <Row
          label="Format audio"
          hint="Audacity ne lit pas le M4A sans FFmpeg externe — le MP3, si."
        >
          <select
            className={selectInput}
            disabled={data.mediaProfile === 'max'}
            value={data.audioFormat}
            onChange={(e) => set('audioFormat', e.target.value as SettingsData['audioFormat'])}
          >
            <option value="mp3">MP3</option>
            <option value="m4a">M4A (AAC)</option>
          </select>
        </Row>
        <Row
          label="Conteneur vidéo"
          hint={
            data.mediaProfile === 'max'
              ? 'Forcé à MKV en qualité maximale : seul conteneur qui accepte VP9/AV1 + Opus.'
              : 'MP4 = le plus universel. MKV accepte davantage de pistes (sous-titres, langues).'
          }
        >
          <select
            className={selectInput}
            disabled={data.mediaProfile === 'max'}
            value={data.mediaProfile === 'max' ? 'mkv' : data.videoContainer}
            onChange={(e) =>
              set('videoContainer', e.target.value as SettingsData['videoContainer'])
            }
          >
            <option value="mp4">MP4 (H.264 + AAC)</option>
            <option value="mkv">MKV</option>
          </select>
        </Row>
      </Card>

      <Card title="Performance">
        <Row label="Téléchargements simultanés" hint="1 à 10">
          <input
            type="number"
            min={1}
            max={10}
            className={numberInput}
            value={data.concurrency}
            onChange={(e) => set('concurrency', Number(e.target.value))}
          />
        </Row>
        <Row label="Fragments simultanés (HLS/DASH)" hint="1 à 16 — accélère les flux segmentés">
          <input
            type="number"
            min={1}
            max={16}
            className={numberInput}
            value={data.concurrentFragments}
            onChange={(e) => set('concurrentFragments', Number(e.target.value))}
          />
        </Row>
      </Card>

      <Card title="Réseau">
        <Row label="Proxy" hint="http://, https:// ou socks5:// — vide = aucun">
          <TextSetting
            value={data.proxy}
            placeholder="socks5://127.0.0.1:1080"
            onCommit={(v) => commit('proxy', v)}
          />
        </Row>
        <Row label="Cookies depuis le navigateur" hint="Pour les contenus derrière connexion">
          <select
            className={selectInput}
            value={data.cookiesFromBrowser}
            onChange={(e) => set('cookiesFromBrowser', e.target.value)}
          >
            <option value="">Aucun</option>
            <option value="firefox">Firefox (recommandé)</option>
            <option value="chrome">Chrome</option>
            <option value="edge">Edge</option>
            <option value="brave">Brave</option>
          </select>
        </Row>
      </Card>

      <Card title="Extraction & mises à jour">
        <Row label="Secours client YouTube" hint="Réessaie avec d'autres clients (tv, mweb…)">
          <input
            type="checkbox"
            className="no-drag h-4 w-4"
            checked={data.youtubeClientFallback}
            onChange={(e) => set('youtubeClientFallback', e.target.checked)}
          />
        </Row>
        <Row label="Canal yt-dlp">
          <select
            className={selectInput}
            value={data.ytdlpChannel}
            onChange={(e) => set('ytdlpChannel', e.target.value as SettingsData['ytdlpChannel'])}
          >
            <option value="stable">Stable</option>
            <option value="nightly">Nightly</option>
          </select>
        </Row>
        <Row label="Mettre à jour yt-dlp au démarrage">
          <input
            type="checkbox"
            className="no-drag h-4 w-4"
            checked={data.autoUpdateYtdlp}
            onChange={(e) => set('autoUpdateYtdlp', e.target.checked)}
          />
        </Row>
        <Row
          label="Composants"
          hint={`yt-dlp ${ytdlp?.version ?? '—'} · ffmpeg ${ffmpeg?.version ?? '—'} · ffprobe ${
            ffprobe?.installed ? 'installé' : 'ABSENT'
          } · Deno ${deno?.installed ? 'installé' : 'absent'}`}
        >
          <Button variant="outline" size="sm" onClick={updateYtdlp} disabled={updating}>
            {updating ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <RefreshCw className="h-4 w-4" />
            )}
            Mettre à jour
          </Button>
        </Row>
        <Row label="Version de l’application" hint={appUpdate || undefined}>
          <Button variant="outline" size="sm" onClick={checkAppUpdate}>
            <RefreshCw className="h-4 w-4" /> Vérifier
          </Button>
        </Row>
      </Card>

      <Card title="Diagnostic">
        <Row
          label="Journaux"
          hint="Arguments passés à yt-dlp et ffmpeg, avertissements, erreurs et codes de sortie"
        >
          <Button variant="outline" size="sm" onClick={() => window.downloady.system.openLogs()}>
            <FileText className="h-4 w-4" /> Ouvrir les logs
          </Button>
        </Row>
      </Card>

      <Card title="Reprise automatique des échecs">
        <Row label="Activer">
          <input
            type="checkbox"
            className="no-drag h-4 w-4"
            checked={data.autoRetryEnabled}
            onChange={(e) => set('autoRetryEnabled', e.target.checked)}
          />
        </Row>
        <Row label="Intervalle (secondes)" hint="5 à 3600">
          <input
            type="number"
            min={5}
            max={3600}
            className={numberInput}
            disabled={!data.autoRetryEnabled}
            value={data.autoRetryIntervalSec}
            onChange={(e) => set('autoRetryIntervalSec', Number(e.target.value))}
          />
        </Row>
        <Row label="Tentatives maximum" hint="1 à 20">
          <input
            type="number"
            min={1}
            max={20}
            className={numberInput}
            disabled={!data.autoRetryEnabled}
            value={data.autoRetryMaxAttempts}
            onChange={(e) => set('autoRetryMaxAttempts', Number(e.target.value))}
          />
        </Row>
      </Card>
    </div>
  )
}
