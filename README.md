# Mastering de poche

PWA de mastering qui tourne entièrement dans le navigateur, pensée pour le téléphone. Aucun fichier ne quitte l'appareil.

**Chaîne :** coupe-bas → égaliseur 3 bandes → compresseur stéréo lié → largeur stéréo (M/S) → saturation (PurestDrive ou Spiral d'Airwindows) → gain d'entrée → clipper suréchantillonné 2× → limiteur à anticipation 5 ms → mesure LUFS (ITU-R BS.1770).

**Fonctions :** écoute en direct, comparaison avec l'original à volume égal, préréglages, réglage automatique du gain vers une cible LUFS, bilan (LUFS intégré, crête réelle 4×), export WAV 16 bits (dither TPDF) ou 24 bits en 44,1 / 48 kHz, partage Android.

## Fichiers
- `index.html` : interface, mesures, rendu hors temps réel, export
- `worklet.js` : traitement audio (AudioWorklet)
- `sw.js`, `manifest.webmanifest`, `icon-*.png` : installation PWA et hors ligne

## Mise en ligne
Settings → Pages → Deploy from branch → `main` / racine. L'app est ensuite à `https://<compte>.github.io/<dépôt>/`, installable depuis le menu de Chrome.

## Crédits
Saturations PurestDrive et Spiral : algorithmes d'[Airwindows](https://www.airwindows.com) (Chris Johnson), sous licence MIT. La notice de licence est reprise en tête de `worklet.js`.
