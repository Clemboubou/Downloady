# Tests de Downloady

Quatre niveaux, du plus isolé au plus réel. Aucune dépendance à installer : le
runner est celui de Node (`node --test`), et la compilation du TypeScript passe
par l'esbuild déjà présent via Vite.

```bash
node tests/run-all.mjs          # tout
node tests/run-all.mjs 1 4      # seulement unitaires + système (aucun réseau)
```

Les journaux atterrissent dans `tests/logs/` (`resultats.log` = sortie complète).

## Les quatre niveaux

| Fichier | Niveau | Ce qu'il vérifie | Réseau |
|---|---|---|---|
| `1-unitaires.test.mjs` | **Unitaire** | Une fonction isolée : validation d'URL, arguments construits pour yt-dlp et ffmpeg, parsing de la progression. Aucun binaire lancé. | non |
| `2-integration.test.mjs` | **Intégration** | Plusieurs briques réelles ensemble : les vrais binaires répondent-ils comme le code le suppose ? yt-dlp est interrogé en simulation (`--simulate`) pour révéler le format qu'il *choisirait*. | oui |
| `3-e2e.test.mjs` | **Bout en bout** | Le parcours complet d'un utilisateur : coller une URL → analyser → télécharger → ouvrir le fichier. Utilise le code réel de l'app (`YtDlp.ts` compilé). | oui |
| `4-systeme.test.mjs` | **Système** | L'installation réelle sur cette machine : binaires présents, base de données cohérente, fichiers déjà livrés à l'utilisateur, compilation du projet. | non |

## Comment lire un échec

Les tests décrivent le comportement **attendu d'une application correcte**, pas
le comportement actuel. Un test rouge n'est donc pas un test cassé : c'est un
bug documenté. Chacun porte la référence du finding correspondant dans le
rapport d'audit (`#R1`, `#J5`…).

Une fois les correctifs appliqués, ces tests doivent virer au vert — c'est leur
raison d'être : ils empêchent la régression de revenir.

## Le truc à connaître

`fake-child-process.mjs` remplace le module `child_process` à la compilation
(via `--alias` d'esbuild) pour les tests unitaires. Il enregistre les arguments
au lieu de lancer un processus. Son état vit sur `globalThis` : esbuild *inline*
ce module dans chaque bundle, donc sans ça chaque service testé en aurait sa
propre copie et le test ne verrait rien.

## Critère « exploitable »

`isNleCompatible()` dans `helpers.mjs` encode la règle centrale : un fichier
n'est utile que s'il est **importable dans un logiciel de montage**. Sony Vegas
et Audacity ne décodent nativement ni VP9, ni AV1, ni Opus, ni Vorbis — quelle
que soit l'extension du fichier. Un `.mp4` peut donc parfaitement être refusé.
