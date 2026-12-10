# Downloady

Gestionnaire personnel de téléchargement de médias (vidéo, audio, sous-titres) pour le bureau.
Clone perso de 9xbuddy, **sans compte ni abonnement**, propulsé par **yt-dlp** + **ffmpeg**.

## Stack

Electron 43 · React 19 · Vite 8 · Tailwind v4 · Zustand · TypeScript · `node:sqlite`.
Moteur : yt-dlp (extraction + téléchargement), ffmpeg (fusion/conversion/découpe), Deno (nsig YouTube).

## Fonctionnement

Les binaires **yt-dlp**, **ffmpeg** et **Deno** sont téléchargés au premier lancement dans
`userData/bin` (hors application → conformité GPL + mises à jour). Tout est 100 % local ; les seules
requêtes réseau servent à l'extraction et au téléchargement des médias.

## Fonctionnalités

- **Extraction** : coller une URL → analyse (`--dump-single-json`) → choix qualité/format/audio/sous-titres.
- **Téléchargement** : file d'attente durable (SQLite/WAL), concurrence configurable, pause/reprise
  (`-c`), progression temps réel, reprise auto des échecs.
- **Robustesse YouTube** : cascade de clients (`tv`, `mweb`…), Deno pour nsig, mise à jour yt-dlp
  (stable/nightly, préparée à côté et appliquée quand aucun process ne l'utilise), classification
  d'erreurs.
- **En masse (bulk)** : multi-URL, import CSV/TXT, développement de playlist.
- **Édition** : conversion MP3, découpe avec fondus, compression AV1 sous une taille visée (un encodeur par
  CCD, décodage NVDEC), y compris pour un fichier choisi sur le disque (ffmpeg).
- **Confort** : thème clair/sombre, français et anglais, deep-link `downloady://process?url=…`,
  mises à jour applicatives (electron-updater).

## Développement

```bash
npm install --legacy-peer-deps
node node_modules/electron/install.js  # binaire Electron : npm install ne le télécharge pas
npm run dev          # lance l'app en développement
npm run typecheck    # vérification TypeScript (node + web)
npm run build        # build de production (out/)
npm run build:win    # installeur Windows NSIS (dist/)
```

## Architecture

```
src/
├── shared/ipc.ts              # contrat IPC typé (canaux, événements, types)
├── main/                      # process principal (Node)
│   ├── index.ts               # fenêtre, IPC, cycle de vie
│   └── services/
│       ├── BinaryManager.ts   # téléchargement/màj yt-dlp/ffmpeg/deno
│       ├── YtDlp.ts           # analyse + téléchargement (spawn, progress-template)
│       ├── DownloadsDB.ts     # SQLite (node:sqlite), WAL, réconciliation
│       ├── DownloadQueue.ts   # file, concurrence, fallback client, auto-retry
│       ├── FFmpeg.ts          # conversion MP3, découpe/fondus
│       ├── MediaEditor.ts     # post-traitement → nouvelles lignes
│       ├── Settings.ts        # réglages (userData/settings.json)
│       ├── Updater.ts         # electron-updater
│       └── deepLink.ts        # validation downloady://
├── preload/index.ts           # pont contextBridge (window.downloady)
└── renderer/src/              # UI React
    ├── screens/               # Home, Downloads, MyFiles, Settings, Setup, BulkPanel
    ├── stores/                # Zustand (downloads, settings, UI)
    └── lib/                   # utils, i18n
```

## Licences

yt-dlp (Unlicense) et ffmpeg (GPL) sont téléchargés au runtime, non redistribués. Downloady est
un usage strictement personnel.
