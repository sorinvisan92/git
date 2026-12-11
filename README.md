# Catalog agregat MGU Store (BMW iDrive 7)

Un singur repository de adăugat în [MGU Store](https://github.com/robertnisipeanu/mgu-store) pe mașină, în locul a zeci de surse. Un workflow GitHub Actions citește la fiecare 6 ore toate repo-urile upstream din [`sources.json`](sources.json), rezolvă conflictele de ID, verifică dependențele și publică un singur `catalog.json` în release-ul `catalog` al acestui repository.

## Instalare în MGU Store

1. Settings → **Add source** → `sorinvisan92/git` (doar `owner/repo`, fără sufix).
2. Alege **Releases**. Store-ul citește `catalog.json` din release-ul `catalog`.
3. Instalează aplicațiile. Dependențele (de ex. `jap-node22`) se instalează automat înaintea aplicației.

Fără token, Store-ul descarcă `github.com/<repo>/releases/download/catalog/catalog.json` și pachetele de pe host-urile web GitHub, care nu intră în rate limit-ul API-ului. Alternativ, adresa HTTPS a fișierului `catalog.json` poate fi adăugată direct ca sursă de tip catalog.

Sursele implicite ale Store-ului (de ex. `robertnisipeanu/idrive-apps`) pot rămâne: un ID oferit de două surse apare de două ori, iar actualizările vin doar din sursa care l-a instalat. Le poți șterge pe cele deja agregate aici.

## Cum funcționează

Formatul de mai jos a fost verificat în codul MGU Store (`docs/PUBLISHING.md`, `native/mgu-updater/go/catalog.go` și `sources_github.go`), nu presupus.

**Ce citește Store-ul.** Pe canalul *Releases* al unei surse GitHub, Store-ul citește `catalog.json` din release-ul `catalog` (schema 2). Dacă acesta lipsește, citește asset-urile `<id>@<x.y.z>.tgz` / `.mgu` din releases. Pe canalele *Tags* și *branch*, citește `mgu-repo.json` și construiește aplicațiile din sursă, pe unitate.

**Ce publică acest repository.** Un `catalog.json` cu schema 2: `{ "schema": 2, "components": [...] }`. Fiecare componentă are `id`, `kind` (`app` sau `tool`), `version` (`x.y.z`) și `artifact` cu `name` = `<id>@<version>.tgz`, `size`, `sha256` și `url`. Câmpurile opționale (`requires`, `optional`, `uninstallable`, `mguHmi`, `mguProvides`, `mguNeeds`, `build`, `texts`, `highest`, `icon`, `iconSha256`) sunt preluate exact cum le publică upstream-ul.

**Fără mirror de binare.** Store-ul descarcă `artifact.url` de la orice adresă HTTPS și verifică dimensiunea și SHA-256 înainte de instalare. De aceea URL-urile din catalog duc direct la release-urile repo-urilor originale. Singurul fișier urcat aici este `catalog.json`; nicio arhivă nu intră în istoricul Git sau în release-urile acestui repo.

**Cum e citită fiecare sursă.**

| Layout upstream | Ce face agregatorul |
|---|---|
| Release `catalog` | Preia intrările; transformă referințele relative (artefact, icon) în URL-uri absolute către release-ul upstream. |
| Asset-uri `<id>@x.y.z.tgz` în releases | Ia cea mai nouă versiune a fiecărui ID (`.tgz` înaintea `.mgu`, fără draft-uri; prerelease doar pe canalul `prereleases`). Descarcă pachetul o singură dată pentru SHA-256, apoi folosește hash-ul din `state.json` cât timp asset-ul nu se schimbă. Titlurile și iconițele vin din `mgu-store.json`, dacă există. |
| Repo tree (`mgu-repo.json`) | Nu poate fi agregat: aplicațiile se construiesc pe unitate, cu SDK-ul BMW extras de pe mașină, iar un catalog listează doar pachete construite. Componentele sunt inventariate pentru verificarea dependențelor și în README, ca surse de adăugat direct. |

## Structura repository-ului

| Fișier | Rol |
|---|---|
| [`sources.json`](sources.json) | Repo-urile monitorizate, în ordinea priorității |
| [`catalog.json`](catalog.json) | Catalogul generat; copia lui e urcată în release-ul `catalog` |
| [`state.json`](state.json) | Starea generată: pentru fiecare pachet sursa, versiunea, tag-ul, data sincronizării, artefactul cu SHA-256 și dacă a fost verificat prin descărcare; pentru fiecare sursă layout-ul, ce publică, hash-ul catalogului upstream și erorile |
| [`scripts/sync.mjs`](scripts/sync.mjs) | Scriptul de sincronizare (Node.js 22, fără dependențe) |
| [`scripts/lib/`](scripts/lib) | Module: transport GitHub, format catalog, citire upstream, conflicte și dependențe, stare, README, rezumat, publicare |
| [`test/`](test) | Teste `node:test`, fără rețea |
| [`.github/workflows/sync.yml`](.github/workflows/sync.yml) | Workflow-ul: cron, manual, la modificarea `sources.json` |

## `sources.json`

```json
{
  "reference": [{ "repo": "robertnisipeanu/mgu-store", "notes": "..." }],
  "sources": [
    { "repo": "JustAnotherPU/mgu-apps", "enabled": true, "channel": "releases", "include": [], "exclude": [], "notes": "" }
  ]
}
```

| Câmp | Semnificație |
|---|---|
| `repo` | `owner/repo` |
| `enabled` | `false` scoate sursa (și pachetele ei) din catalog |
| `channel` | `releases` (implicit) sau `prereleases`: include și release-urile marcate prerelease. Se aplică doar layout-ului cu asset-uri în releases; un release `catalog` e unic. |
| `include` | Doar aceste ID-uri (gol = toate) |
| `exclude` | Aceste ID-uri nu intră niciodată (de ex. a doua implementare Waze HUD) |
| `notes` | Text liber, afișat în README |
| `reference` | Surse citite doar pentru dependențe, niciodată republicate: sursa built-in a Store-ului, prezentă pe orice mașină (`mgu-deploy`, `mgu-render`, `mgu-python`, `mgu-uplink`...) |

Câmpurile necunoscute, repo-urile duplicate și ID-urile aflate și în `include`, și în `exclude` opresc rularea cu o eroare clară.

## Conflicte și dependențe

- **Un ID o singură dată.** Store-ul respinge tot catalogul dacă un ID apare de două ori. Câștigă prima sursă din `sources.json`, după `include`/`exclude`. Fiecare conflict e logat cu ambele versiuni și cu motivul: artefact identic, prioritate, versiune mai nouă ignorată (warning) sau ID al sursei built-in (care nu e niciodată umbrit). Exemplu real: `jap-node22` e publicat și de `mgu-apps`, și de `ridetube`.
- **ID-uri dublate în sursele directe** (de ex. `cluster_themes` în `bimmer-lab/apps` și `jonthepilot/apps`) sunt raportate: Store-ul ar instala a doua copie ca `<id>2`.
- **Dependențe.** Fiecare `requires` (`{"<id>": "<versiune minimă>"}`) și `mguNeeds` e rezolvat la fel ca pe unitate: întâi în catalog, apoi în sursa built-in. Problemele apar în log și în rezumat: *doar într-o sursă directă* (de ex. `mgu-inputgate` din `idrive7-apps`), *versiune prea veche*, *exclusă în sources.json* sau *lipsește*.

## Reziliență și idempotență

- O sursă ștearsă, privată sau cu catalog corupt e marcată cu eroare în `state.json` (cu data primei apariții). Pachetele ei din ultima sincronizare reușită rămân în catalog, iar celelalte surse se sincronizează normal.
- Erorile temporare (rețea, 5xx, rate limit) păstrează ultima stare bună, fără să modifice `state.json`.
- Artefactele noi sau modificate sunt descărcate și verificate (dimensiune + SHA-256). Un artefact care nu corespunde catalogului upstream nu intră în catalog; rămâne versiunea anterioară, dacă exista.
- `catalog.json` e validat cu regulile Store-ului înainte de scriere: un catalog invalid nu e publicat niciodată.
- Datele din `state.json` și README se schimbă doar când se schimbă conținutul. O rulare fără noutăți upstream nu produce commit și nu reurcă nimic (publicarea compară SHA-256 cu asset-ul existent).

## API GitHub și rate limit

- Cu `GITHUB_TOKEN`, descoperirea folosește GraphQL: un request pentru câte 20 de repo-uri (flag-uri repo, release-ul `catalog` și asset-urile lui, `mgu-repo.json`). Un al doilea request se face doar pentru repo-urile care publică asset-uri direct în releases. 100 de surse costă câteva puncte din cele 1000/oră.
- Fișierele (`catalog.json`, manifeste, pachete) se descarcă de pe `github.com/.../releases/download`, `raw.githubusercontent.com` și git, care nu consumă rate limit API.
- Fără token (sau dacă GraphQL refuză tokenul), scriptul trece pe transportul `web`, complet anonim. Acesta nu poate lista asset-urile din releases; sursele care le folosesc își păstrează ultima stare bună.

## Workflow

`.github/workflows/sync.yml` rulează:

- la fiecare 6 ore (cron);
- manual (Actions → *Sync MGU catalog* → *Run workflow*), cu opțiunile `dry_run` și `publish_mode`;
- la push pe `main` care modifică `sources.json`, `scripts/` sau workflow-ul (și `catalog.json`, după un PR de sincronizare aprobat).

Workflow-ul are permisiunile minime (`contents: write`, `pull-requests: write`) și un grup de concurență, deci două sincronizări nu rulează simultan. Rezumatul (pachete noi, actualizate, neschimbate, erori, conflicte, dependențe) apare în pagina rulării.

**`PUBLISH_MODE`** (variabilă de repository, implicit `direct`):

| Valoare | Comportament |
|---|---|
| `direct` | Commit pe `main` cu `catalog.json`, `state.json`, `README.md`, apoi publicare imediată în release-ul `catalog`. |
| `pr` | Commit pe branch-ul `catalog-sync` și un Pull Request cu diff-ul versiunilor și SHA-256. Release-ul primește doar ce e pe `main`, deci noul catalog e publicat după merge. |

## Rulare locală

```sh
node scripts/sync.mjs --dry-run                      # citește tot, nu scrie nimic
node scripts/sync.mjs --dry-run --out /tmp/catalog   # scrie fișierele generate în /tmp/catalog
node scripts/sync.mjs --dry-run --only JustAnotherPU/mgu-apps,ALMSTRA/idv7lol
node scripts/sync.mjs --dry-run --no-verify          # fără descărcarea pachetelor noi
node scripts/sync.mjs                                # actualizează catalog.json, state.json, README.md
GITHUB_REPOSITORY=owner/repo node scripts/sync.mjs publish --dry-run
npm test
```

`GITHUB_TOKEN` (sau `GH_TOKEN`) activează transportul GraphQL. `--transport web|graphql` alege transportul explicit. În spatele unui proxy HTTP, rulează cu `NODE_USE_ENV_PROXY=1` (Node ≥ 22.21).

## Inițializare pe GitHub

1. Fă push la acest conținut pe branch-ul `main` al repository-ului (public: Store-ul descarcă fără token).
2. **Settings → Actions → General**:
   - *Actions permissions*: *Allow all actions and reusable workflows* (sau permite `actions/checkout` și `actions/setup-node`);
   - *Workflow permissions*: **Read and write permissions**;
   - pentru `PUBLISH_MODE=pr`: bifează **Allow GitHub Actions to create and approve pull requests**.
3. Opțional, **Settings → Secrets and variables → Actions → Variables**: `PUBLISH_MODE` = `direct` sau `pr`.
4. Dacă `main` are branch protection care cere PR-uri, folosește `PUBLISH_MODE=pr` (modul `direct` face push pe `main`).
5. **Actions → Sync MGU catalog → Run workflow** (întâi cu `dry_run`, apoi fără). Prima rulare creează release-ul `catalog` și urcă `catalog.json`.
6. În MGU Store: Add source → `owner/repo` → Releases.

## Catalog

<!-- BEGIN GENERATED CATALOG (scripts/sync.mjs) -->
_Catalog actualizat la 2026-12-11 · 37 pachete · `catalog.json` SHA-256 `da2c530cceaeef37dd917767f3cd4db42558e3fe932cc42ab3fed225f587bbf5`_

### Aplicații și unelte agregate

| Pachet | ID | Tip | Versiune | Sursă upstream | Sincronizat |
|---|---|---|---|---|---|
| myAirPlay service | `aurelm-myairplay` | tool | 1.0.1 | [aurelmarius/bmw-apps](https://github.com/aurelmarius/bmw-apps) | 2026-12-11 |
| TVH Player service | `aurelm-tvhplayer` | tool | 1.0.2 | [aurelmarius/bmw-apps](https://github.com/aurelmarius/bmw-apps) | 2026-12-11 |
| Apex Chase | `aurelm_apex_chase` | app | 1.0.0 | [aurelmarius/bmw-games](https://github.com/aurelmarius/bmw-games) | 2026-12-11 |
| Blackjack | `aurelm_blackjack` | app | 1.0.1 | [aurelmarius/bmw-games](https://github.com/aurelmarius/bmw-games) | 2026-12-11 |
| Engine Care | `aurelm_engine_care` | app | 1.5.2 | [aurelmarius/bmw-apps](https://github.com/aurelmarius/bmw-apps) | 2026-12-11 |
| Hybrid Cost | `aurelm_hybrid_cost` | app | 1.1.2 | [aurelmarius/bmw-apps](https://github.com/aurelmarius/bmw-apps) | 2026-12-11 |
| Lap Record | `aurelm_lap_record` | app | 1.0.0 | [aurelmarius/bmw-games](https://github.com/aurelmarius/bmw-games) | 2026-12-11 |
| Lucky Sevens | `aurelm_lucky_sevens` | app | 1.1.0 | [aurelmarius/bmw-games](https://github.com/aurelmarius/bmw-games) | 2026-12-11 |
| myAirPlay | `aurelm_myairplay` | app | 1.0.3 | [aurelmarius/bmw-apps](https://github.com/aurelmarius/bmw-apps) | 2026-12-11 |
| M Pinball | `aurelm_pinball` | app | 1.0.1 | [aurelmarius/bmw-games](https://github.com/aurelmarius/bmw-games) | 2026-12-11 |
| Pit Wall | `aurelm_pit_wall` | app | 1.0.0 | [aurelmarius/bmw-games](https://github.com/aurelmarius/bmw-games) | 2026-12-11 |
| Ridge Duel | `aurelm_ridge_duel` | app | 1.0.1 | [aurelmarius/bmw-games](https://github.com/aurelmarius/bmw-games) | 2026-12-11 |
| Snake | `aurelm_snake` | app | 1.0.0 | [aurelmarius/bmw-games](https://github.com/aurelmarius/bmw-games) | 2026-12-11 |
| Solitaire | `aurelm_solitaire` | app | 1.0.0 | [aurelmarius/bmw-games](https://github.com/aurelmarius/bmw-games) | 2026-12-11 |
| Street Siege | `aurelm_street_siege` | app | 1.1.0 | [aurelmarius/bmw-games](https://github.com/aurelmarius/bmw-games) | 2026-12-11 |
| Track Defender | `aurelm_track_defender` | app | 1.0.0 | [aurelmarius/bmw-games](https://github.com/aurelmarius/bmw-games) | 2026-12-11 |
| TVH Player | `aurelm_tvhplayer` | app | 1.0.7 | [aurelmarius/bmw-apps](https://github.com/aurelmarius/bmw-apps) | 2026-12-11 |
| Wheel Heating | `aurelm_wheel_heat` | app | 1.0.6 | [aurelmarius/bmw-apps](https://github.com/aurelmarius/bmw-apps) | 2026-12-11 |
| Cluster renderer | `cluster-render` | tool | 0.9.4 | [robertnisipeanu/idrive-apps](https://github.com/robertnisipeanu/idrive-apps) | 2026-12-11 |
| Ambient Drive Service | `dorin-ambient` | tool | 0.2.6 | [dorindumitras/ambient-drive](https://github.com/dorindumitras/ambient-drive) | 2026-12-11 |
| Ambient Drive | `dorin_ambientdrive` | app | 0.2.8 | [dorindumitras/ambient-drive](https://github.com/dorindumitras/ambient-drive) | 2026-12-11 |
| eq_config | `getproger_eq_config` | app | 0.0.5 | [timokhin/id7-eq-config](https://github.com/timokhin/id7-eq-config) | 2026-12-11 |
| idv7lol | `idv7lol` | app | 0.2.35 | [ALMSTRA/idv7lol](https://github.com/ALMSTRA/idv7lol) | 2026-12-11 |
| Moonride streaming service | `jap-moonride` | tool | 0.3.4 | [JustAnotherPU/moonride](https://github.com/JustAnotherPU/moonride) | 2026-12-11 |
| Node.js 22 | `jap-node22` | tool | 22.23.4 | [JustAnotherPU/mgu-apps](https://github.com/JustAnotherPU/mgu-apps) | 2026-12-11 |
| RideTube service | `jap-ridetube-d` | tool | 0.5.13 | [JustAnotherPU/ridetube](https://github.com/JustAnotherPU/ridetube) | 2026-12-11 |
| RideWatch service | `jap-ridewatch` | tool | 0.3.2 | [JustAnotherPU/ridewatch](https://github.com/JustAnotherPU/ridewatch) | 2026-12-11 |
| Waze HUD on cluster | `jap-waze-on-cluster` | tool | 1.2.0 | [JustAnotherPU/waze-hud](https://github.com/JustAnotherPU/waze-hud) | 2026-12-11 |
| wireproxy | `jap-wireproxy` | tool | 1.1.3 | [JustAnotherPU/mgu-apps](https://github.com/JustAnotherPU/mgu-apps) | 2026-12-11 |
| Moonride | `jap_moonride` | app | 0.3.4 | [JustAnotherPU/moonride](https://github.com/JustAnotherPU/moonride) | 2026-12-11 |
| RideTube | `jap_ridetube` | app | 0.7.2 | [JustAnotherPU/ridetube](https://github.com/JustAnotherPU/ridetube) | 2026-12-11 |
| RideWatch | `jap_ridewatch` | app | 0.3.2 | [JustAnotherPU/ridewatch](https://github.com/JustAnotherPU/ridewatch) | 2026-12-11 |
| iDrive Monitor | `jap_sysmon` | app | 1.0.6 | [JustAnotherPU/mgu-apps](https://github.com/JustAnotherPU/mgu-apps) | 2026-12-11 |
| Waze HUD | `jap_waze_cluster` | app | 1.0.2 | [JustAnotherPU/waze-hud](https://github.com/JustAnotherPU/waze-hud) | 2026-12-11 |
| Full-width touch | `mgu-render-id7-touch` | tool | 1.4.0 | [JustAnotherPU/ridetube](https://github.com/JustAnotherPU/ridetube) | 2026-12-11 |
| Maps on cluster | `robertn_waze_cluster` | app | 0.7.1 | [robertnisipeanu/idrive-apps](https://github.com/robertnisipeanu/idrive-apps) | 2026-12-11 |
| Maps on cluster | `waze-on-cluster` | tool | 0.16.1 | [robertnisipeanu/idrive-apps](https://github.com/robertnisipeanu/idrive-apps) | 2026-12-11 |

### Surse monitorizate

| # | Sursă | Layout | Stare | În catalog | Note |
|---|---|---|---|---|---|
| 1 | [JustAnotherPU/mgu-apps](https://github.com/JustAnotherPU/mgu-apps) | release `catalog` | ok | 3 | Obligatoriu pentru dependente runtime (jap-node22 pentru Moonride, wireproxy/Tailscale, iDrive Monitor) |
| 2 | [cauliflowermossgrape/idrive7-apps](https://github.com/cauliflowermossgrape/idrive7-apps) | repo tree (`mgu-repo.json`) | directă (nu poate fi agregată) | 0 | Repo de baza (include utilitare de sistem si mgu-uplink) |
| 3 | [robertnisipeanu/idrive-apps](https://github.com/robertnisipeanu/idrive-apps) | release `catalog` | ok | 3 | Repo de baza aplicatii iDrive 7 |
| 4 | [ALMSTRA/idv7lol](https://github.com/ALMSTRA/idv7lol) | release `catalog` | ok | 1 | Repo de baza (teme cluster, cluster-render, Waze on cluster) |
| 5 | [bimmer-lab/apps](https://github.com/bimmer-lab/apps) | repo tree (`mgu-repo.json`) | directă (nu poate fi agregată) | 0 | Cluster Themes (GT3, Vector, M view) si HUD Widgets |
| 6 | [JustAnotherPU/waze-hud](https://github.com/JustAnotherPU/waze-hud) | release `catalog` | ok | 2 | Waze turn-by-turn pe HUD/cluster - atentie la conflict daca folosesti alta versiune de Waze-on-cluster |
| 7 | [jonthepilot/apps](https://github.com/jonthepilot/apps) | repo tree (`mgu-repo.json`) | directă (nu poate fi agregată) | 0 | Teme cluster (GT3, Track, Retro 80s) |
| 8 | [alexarghir98/AAR](https://github.com/alexarghir98/AAR) | repo tree (`mgu-repo.json`) | directă (nu poate fi agregată) | 0 | Teme cluster AAR |
| 9 | [FDX100/KB](https://github.com/FDX100/KB) | repo tree (`mgu-repo.json`) | directă (nu poate fi agregată) | 0 | Teme cluster bazate pe cluster-render |
| 10 | [JustAnotherPU/moonride](https://github.com/JustAnotherPU/moonride) | release `catalog` | ok | 2 | Client Moonlight game streaming (depinde de jap-node22 din JustAnotherPU/mgu-apps) |
| 11 | [JustAnotherPU/ridetube](https://github.com/JustAnotherPU/ridetube) | release `catalog` | ok | 3 | Client YouTube nativ cu SponsorBlock (depinde de mgu-uplink) |
| 12 | [JustAnotherPU/ridewatch](https://github.com/JustAnotherPU/ridewatch) | release `catalog` | ok | 2 | Camere live UniFi Protect / RTSP |
| 13 | [clucraft/jellyfin-idrive](https://github.com/clucraft/jellyfin-idrive) | repo tree (`mgu-repo.json`) | directă (nu poate fi agregată) | 0 | Drivefin - client Jellyfin |
| 14 | [markoni1408/mgu-homeassistant](https://github.com/markoni1408/mgu-homeassistant) | repo tree (`mgu-repo.json`) | directă (nu poate fi agregată) | 0 | Client Home Assistant - scriptul trebuie sa il ignore elegant daca nu are inca assets compilate in Releases |
| 15 | [timokhin/id7-eq-config](https://github.com/timokhin/id7-eq-config) | assets în releases | ok | 1 | EQ Config - profiluri egalizator, sound-stage si surround |
| 16 | [dorindumitras/ambient-drive](https://github.com/dorindumitras/ambient-drive) | release `catalog` | ok | 2 | Schimbare automata lumini ambientale in functie de modul de condus |
| 17 | [aurelmarius/bmw-apps](https://github.com/aurelmarius/bmw-apps) | release `catalog` | ok | 7 | Engine Care si Hybrid Cost |
| 18 | [idrive-labs/mgu-apps](https://github.com/idrive-labs/mgu-apps) | — | ⚠️ eroare din 2026-12-11: repository not found (deleted, renamed or private) | 0 | Suita iDrive Labs (Sideways telemetrie drift etc.) |
| 19 | [giuseppesalatino-boop/True-Time](https://github.com/giuseppesalatino-boop/True-Time) | — | ⚠️ eroare din 2026-12-11: repository not found (deleted, renamed or private) | 0 | Masurare 0-100, 100-200, 1/4 mile, 100-0 cu corectie de panta |
| 20 | [grabandrey/m-drive-control](https://github.com/grabandrey/m-drive-control) | repo tree (`mgu-repo.json`) | directă (nu poate fi agregată) | 0 | Dashboard M Drive si controale MHD+ |
| 21 | [hexlay/idrive7-custom-apps](https://github.com/hexlay/idrive7-custom-apps) | repo tree (`mgu-repo.json`) | directă (nu poate fi agregată) | 0 | Aplicatii custom (Spotify / M-Copilot) |
| 22 | [Noahbg/mgu-apps](https://github.com/Noahbg/mgu-apps) | repo tree (`mgu-repo.json`) | directă (nu poate fi agregată) | 0 | OBD Bridge pentru BM3 peste hotspot |
| 23 | [Alvis1337/mgu-ethanol](https://github.com/Alvis1337/mgu-ethanol) | repo tree (`mgu-repo.json`) | directă (nu poate fi agregată) | 0 | Afisare senzor etanol |
| 24 | [aurelmarius/bmw-games](https://github.com/aurelmarius/bmw-games) | assets în releases | ok | 11 | Jocuri GPU 60 fps (Snake etc.) |
| 25 | [kxrxh/doodle-jump-mgu](https://github.com/kxrxh/doodle-jump-mgu) | — | ⚠️ eroare din 2026-12-11: repository not found (deleted, renamed or private) | 0 | Doodle Jump |
| 26 | [iAbadia/idrive-games](https://github.com/iAbadia/idrive-games) | repo tree (`mgu-repo.json`) | directă (nu poate fi agregată) | 0 | Mini-jocuri pentru iDrive |

### Surse de adăugat direct în MGU Store

Aceste repo-uri publică doar cod sursă (`mgu-repo.json`), pe care unitatea îl construiește la instalare. Un `catalog.json` poate lista doar pachete deja construite, așa că ele nu pot fi incluse în catalogul agregat: adaugă-le separat în Store (Settings → Add source → `owner/repo` → branch-ul implicit).

| Sursă | Componente |
|---|---|
| [cauliflowermossgrape/idrive7-apps](https://github.com/cauliflowermossgrape/idrive7-apps) | `ambient_config` 2.8.13, `brake_test` 1.5.34, `car_vitals` 2.28.7, `doom` 1.7.33, `draggy` 2.7.14, `dtc_scanner` 2.15.9, `dyno` 1.6.15, `edrive` 2.11.23, `gforce` 1.7.8, `idrive7-renderd` 2.1.19, `live_adjustments` 0.9.25, `live_data` 1.2.17, `mgu-inputgate` 1.2.2, `redline` 2.1.17, `service` 1.7.8, `warmup` 1.12.12, `zf8hp` 1.5.20 |
| [bimmer-lab/apps](https://github.com/bimmer-lab/apps) | `cluster_themes` 0.19.11, `idrive_hud_widgets` 0.15.10 |
| [jonthepilot/apps](https://github.com/jonthepilot/apps) | `cluster_themes` 0.13.24, `idrive_hud_widgets` 0.10.0 |
| [alexarghir98/AAR](https://github.com/alexarghir98/AAR) | `aar_cluster_themes` 1.3.0 |
| [FDX100/KB](https://github.com/FDX100/KB) | `kurdbimmer_themes` 0.38.0 |
| [clucraft/jellyfin-idrive](https://github.com/clucraft/jellyfin-idrive) | `clucraft-jellyfin` 0.1.0, `clucraft_jellyfin` 0.1.0 |
| [markoni1408/mgu-homeassistant](https://github.com/markoni1408/mgu-homeassistant) | `mdev_homeassistant` 0.1.0 |
| [grabandrey/m-drive-control](https://github.com/grabandrey/m-drive-control) | `andrei_mdrive` 0.9.1, `idrive7-renderd` 2.1.19, `mgu-inputgate` 1.2.0 |
| [hexlay/idrive7-custom-apps](https://github.com/hexlay/idrive7-custom-apps) | `m_copilot` 2.0.0, `speed_limit` 1.0.13, `spotify` 2.0.0 |
| [Noahbg/mgu-apps](https://github.com/Noahbg/mgu-apps) | `mgu-fscpatch` 1.0.0, `mgu-obd-adapter` 1.0.0, `noahg_fscpatcher` 1.0.0, `noahg_obdbridge` 1.0.0 |
| [Alvis1337/mgu-ethanol](https://github.com/Alvis1337/mgu-ethanol) | `alvis_ethanol` 0.3.2 |
| [iAbadia/idrive-games](https://github.com/iAbadia/idrive-games) | `iabadia_m_arcade` 0.1.3 |
<!-- END GENERATED CATALOG -->
