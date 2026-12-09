# Guide de test hardware — `LEMMA READER ONYX` (P1.2-C)

Guide pratique pour qualifier physiquement le lecteur de production avec le backend natif **ONYX** (`org.lemma.app.onyx`) sur **BOOX Go 10.3**. Voir aussi la référence technique dans [P1.2-C — Native ink](p1-2-c-native-ink.md).

> **Important :** ce build ONYX est expérimental (`P1_2_C_IN_PROGRESS`). Ne pas le redistribuer (même restriction de licence que le Hardware Lab).

---

## 1. Quelle application ouvrir sur la tablette ?

Quatre applications LEMMA peuvent coexister sur la tablette :

| Nom dans le lanceur BOOX | Package Android | Rôle |
|---|---|---|
| `LEMMA BASELINE` | `org.lemma.hardwarelab` | Prototype P0 Hardware Lab (Android `MotionEvent`, hors-ligne) |
| `LEMMA ONYX` | `org.lemma.hardwarelab.onyx` | Prototype P0 Hardware Lab (ONYX SDK, hors-ligne) |
| `LEMMA READER` | `org.lemma.app` | Lecteur de production (moteur Android `MotionEvent`) |
| **`LEMMA READER ONYX`** | **`org.lemma.app.onyx`** | **Lecteur de production + backend natif ONYX (à tester ici)** |

---

## 2. Prérequis et configuration

### Côté PC (pile locale de test)

1. Démarrer la pile Docker (PostgreSQL, app, worker, fake-provider) depuis `c:\Github\lemma` :
   ```powershell
   docker compose --env-file .env -f deploy/compose.yaml -f deploy/compose.test.yaml up -d --wait
   ```
2. Démarrer le proxy HTTPS local (port `8443` → `127.0.0.1:3000`) :
   ```powershell
   node C:\tmp\lemma-qual\https-proxy.mjs
   ```
3. *(Optionnel en USB, si le Wi-Fi n'atteint pas l'IP LAN du PC)* :
   ```powershell
   C:\tools\android-sdk\platform-tools\adb.exe -s C1084226 reverse tcp:8443 tcp:8443
   ```

### Côté tablette (`LEMMA READER ONYX`)

**Préfill automatique (build debug avec `apps/android/prefill.local` présent — voir `apps/android/README.md`) :** à l'installation ou après `pm clear`, l'app démarre directement sur le bon serveur (`https://192.168.1.196:8443`) **déjà connecté avec le compte A**, sans écran de configuration ni écran de connexion (logcat : `LemmaReader: Adopting prefill server URL…` puis `Prefill sign-in HTTP 200`). Les relancements suivants réutilisent la session persistante. Compte préfillé :

- **Compte A** : `learner-a-1796802332@boox-qual.test` / `boox-qual-learner-password-1`
- **Compte B** (test d'isolation, étape 7) : `learner-b-1796802332@boox-qual.test` / `boox-qual-learner-password-1`

Si l'APK vient d'être installé ou réinitialisé :

1. *(Si besoin, dégeler l'app sur ce firmware BOOX avant un lancement ADB)* :
   ```powershell
   C:\tools\android-sdk\platform-tools\adb.exe -s C1084226 shell pm enable org.lemma.app.onyx
   C:\tools\android-sdk\platform-tools\adb.exe -s C1084226 shell pm grant org.lemma.app.onyx android.permission.RECORD_AUDIO
   ```
2. Ouvrez **Applis** → **`LEMMA READER ONYX`** : l'app s'ouvre directement connectée (compte A).
3. *Sans prefill (ou pour changer de serveur/compte)* : menu ⋮ → **Server settings**, entrez `https://192.168.1.196:8443` (ou `https://127.0.0.1:8443` avec `adb reverse`) puis **SAVE AND CONNECT**, et connectez-vous à l'écran **Sign in**.
4. Ouvrez **Library** → **`La conservation de l'énergie`** (leçon scientifique de 9 pages).

---

## 3. Surveiller les logs matériels en direct

Dans un terminal PowerShell pendant toute la session :

```powershell
C:\tools\android-sdk\platform-tools\adb.exe -s C1084226 logcat -c
C:\tools\android-sdk\platform-tools\adb.exe -s C1084226 logcat -s LemmaReader LemmaLab
```

Dès l'ouverture de la leçon, vérifiez la présence de ces lignes :
- `ONYX process init complete (ResManager + RxBaseAction).`
- `ONYX session 1 TouchHelper initialized and raw drawing enabled`
- `Page … accepted: … backend ONYX`

*(Si le logcat indique `backend ANDROID`, relevez l'erreur d'initialisation ONYX juste au-dessus.)*

---

## 4. Protocole de test hardware (8 étapes)

### Étape 1 — Tracé brut ONYX, alignement et latence
1. Tracez plusieurs traits rapides, boucles et mots courts sur la page 1 au stylet.
2. **Attendu écran** : encre fluide sous la pointe du stylet, alignée sans décalage spatial et bornée au cadre de la page.
3. **Attendu logcat** :
   - `ONYX session … callback #…: pen begin`
   - `ONYX session … callback #…: pen point-list received (N samples)`
   - `ONYX session … PEN point-list committed (N samples)`
   - `ONYX replay: onDraw … ms after app receipt; not panel latency`
   - `Persistence … queued`
4. **Mesure objective de latence (optionnel, pour lever le gate P0-H)** : filmez en slow-motion (≥ 120 fps) un tracé sur `LEMMA READER ONYX` puis le même geste dans l'application native **Notes** de la BOOX.

### Étape 2 — Séparation stylet / doigt, rejet de paume et contrôles
1. Posez la paume/poignet sur la page en écrivant au stylet.
   - **Attendu** : la paume ne scrolle pas la page, n'ouvre pas Ask et ne trace pas d'encre.
2. Touchez/scrollez la page au **doigt**.
   - **Attendu** : le doigt ne trace jamais d'encre.
3. Tapez au **stylet** sur les boutons hors page (`Next page`, `Previous page`, `Clear ink`, `Library`).
   - **Attendu** : les boutons réagissent au stylet.

### Étape 3 — Gomme physique du stylet
1. Si votre stylet possède un bout gomme, passez-le sur un trait tracé.
2. **Attendu** : le trait disparaît ; logcat enregistre `eraser begin` / `ERASER point-list committed` (ou `ERASER` via `MotionEvent` — à consigner).

### Étape 4 — Résolution sémantique vers Ask (simple, ambiguïté, vide)
1. **1 bloc** : entourez ou soulignez un paragraphe ou une équation.
   - **Attendu** : le panneau **Ask** s'ouvre à droite sans déplacer la page, le calque d'encre se masque (`ONYX session … closed`, `Ask panel open: ink overlay hidden`). Touchez la zone de texte d'Ask **au stylet**, puis touchez **Close** : les traits réapparaissent (`ONYX session … TouchHelper initialized`).
2. **Ambiguïté (2+ blocs)** : tracez un cercle couvrant deux blocs voisins.
   - **Attendu** : le sélecteur d'ambiguïté s'ouvre en haut à droite sans décaler la page ; sélectionnez un bloc au stylet.
3. **Hors bloc** : tracez dans un espace blanc sans bloc.
   - **Attendu** : le message *No text block matched that ink selection* s'affiche en bas à droite sans décaler la page.

### Étape 5 — Effacement sécurisé (`Clear ink`)
1. Touchez **Clear ink** → vérifiez l'apparition de **Confirm clear** et **Cancel** sans effacement immédiat (annulation automatique après 4 s si aucun appui).
2. Touchez **Confirm clear** → l'encre disparaît et logcat affiche `Explicit Clear: sheet cleared and persisted`.

### Étape 6 — Persistance navigation et redémarrage à froid
1. Tracez un repère précis sur la page 1 (par ex. autour d'une équation).
2. Passez en page 2 (**Next page**), puis revenez en page 1 (**Previous page**) : le trait est restauré au même endroit.
3. Tuez le processus depuis PowerShell :
   ```powershell
   C:\tools\android-sdk\platform-tools\adb.exe -s C1084226 shell am force-stop org.lemma.app.onyx
   ```
4. Relancez **`LEMMA READER ONYX`** puis touchez **Resume reading** sur la carte *Continue reading*.
   - **Attendu** : logcat affiche `Page … accepted: N restored strokes … backend ONYX` et le trait reste aligné sur la même équation.

### Étape 7 — Mode hors-ligne et isolation entre comptes
1. Touchez **Download for offline** (passe à *Downloaded for offline*).
2. Coupez le Wi-Fi de la tablette, tuez l'app (`am force-stop org.lemma.app.onyx`) et relancez-la.
   - **Attendu** : badge `Offline` sur **Home**, ouverture instantanée via **Resume reading**, traits locaux restaurés.
3. Réactivez le Wi-Fi, touchez **Sign out**, puis connectez-vous avec le compte B (`learner-b-1796802332@boox-qual.test`).
   - **Attendu** : logcat confirme `Logout: local ink wipe … done`, et le compte B voit une page vierge.

### Étape 8 — Comportement visuel du panneau e-ink
- Après 5 à 10 minutes d'utilisation, notez la présence éventuelle de *ghosting* après fermeture d'Ask, changement de page ou `Clear ink`.

---

## 5. Sauvegarde des preuves et fiche de résultat

Exporter le logcat complet de la session :

```powershell
C:\tools\android-sdk\platform-tools\adb.exe -s C1084226 logcat -d -s LemmaReader LemmaLab > boox-onyx-physical.log
```

| Champ | Valeur |
|---|---|
| Appareil / firmware | `Go103` / `2026-05-19_22-31_4.2-rel_0519_c76f35ce8` |
| APK (`org.lemma.app.onyx`) SHA-256 | `eae27b278f544720ab28dcdf7c1fd7ad7d26bb600964c0e34fd797bbc4472753` |
| Étape 1 — Tracé brut ONYX & latence | PASS (tracé physique OK ; mesure 120 fps vs Notes encore ouverte) |
| Étape 2 — Stylet/doigt/paume/contrôles | PASS paume + boutons stylet ; swipe horizontal ajouté & validé par `adb input swipe` (à re-valider au doigt) |
| Étape 3 — Gomme physique | SKIPPED (stylet sans gomme physique) |
| Étape 4 — Ask (simple / ambiguïté / vide) | PASS après correctif : `ReaderInk.onStroke` résout `setOf(stroke.id)` (dernier trait uniquement) au lieu de l'union des traits |
| Étape 5 — Clear ink (2 temps) | PASS |
| Étape 6 — Persistance nav + force-stop | PASS |
| Étape 7 — Hors-ligne + isolation comptes | PASS |
| Étape 8 — Ghosting / panneau e-ink | _Observations à compléter lors d'une session prolongée_ |
