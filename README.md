# Mastering de poche

Studio de mastering qui tourne entièrement dans le navigateur, pensé pour le téléphone. Aucun fichier ne quitte l'appareil.

App : https://ankool29.github.io/mastering/

## Chaîne de traitement

1. **Correspondance tonale** (option) : filtre FIR à phase linéaire de 8192 coefficients, calculé séparément sur le milieu et les côtés à partir du spectre moyen des passages les plus forts du morceau et de la référence ; lissage par fraction d'octave, correction limitée à ±12 dB.
2. **Égaliseur paramétrique 7 bandes** (formules de l'Audio EQ Cookbook) : coupe-bas 12/24 dB/oct, plateau grave, trois cloches, plateau aigu, coupe-haut ; chaque bande en stéréo, milieu ou côtés ; courbe tactile sur analyseur de spectre (pente 3 dB/oct).
3. **Compresseur de bus** : détection RMS ou crête, filtre de détection, genou réglable, mix parallèle.
4. **Multibande 3 bandes** : filtres Linkwitz-Riley 24 dB/oct avec compensation de phase (somme plate), solo par bande.
5. **Image stéréo** : largeur M/S et graves en mono (passe-haut Linkwitz-Riley sur les côtés).
6. **Saturation** : PurestDrive et Spiral d'Airwindows.
7. **Clipper** suréchantillonné 2× (demi-bande de 95 coefficients).
8. **Limiteur à crête réelle** : détection suréchantillonnée 4× avec les coefficients de l'ITU-R BS.1770-4, anticipation 5 ms.

## Mesures

LUFS momentané, court terme et intégré (ITU-R BS.1770-4), dynamique LRA (EBU Tech 3342), crête réelle, PLR, corrélation de phase, réductions de gain de chaque étage. Réglage automatique du gain vers une cible LUFS.

## Export

WAV 16, 24 bits ou 32 bits flottant, 44,1 ou 48 kHz ; dither TPDF, avec ou sans mise en forme du bruit (filtre psychoacoustique de Wannamaker, 9 coefficients).

## Fichiers
- `index.html` : interface, mesures, analyse spectrale, rendu hors temps réel, export
- `worklet.js` : moteur audio (AudioWorklet)
- `sw.js`, `manifest.webmanifest`, `icon-*.png` : installation PWA et hors ligne

## Crédits
Saturations PurestDrive et Spiral : algorithmes d'[Airwindows](https://www.airwindows.com) (Chris Johnson), sous licence MIT. La notice de licence est reprise en tête de `worklet.js`.
