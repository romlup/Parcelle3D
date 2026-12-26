# Parcelle 3D v2 — France + DOM-TOM + Massifs frontaliers (→ Twinmotion)

Application web française clé en main pour sélectionner une ou plusieurs **parcelles cadastrales** (ou une **zone libre**) en **France métropolitaine, Corse, dans les 8 DROM-COM couverts par l'IGN** et sur les **massifs frontaliers voisins** (Suisse, Italie, Espagne, Andorre, Allemagne, Belgique, Luxembourg — en continuité automatique des contextes français jusqu'à 20 km et en sélection directe *Zone libre*), et exporter un modèle 3D `.glb` + un **pack complet `.zip`** directement prêts pour **Twinmotion (Windows)**, à l'échelle exacte 1:1 en mètres.

> **Territoires & projections automatiques** : `EPSG:2154` (Métropole/Corse & bande frontalière élargie de +50 km — `[40,5°–52,1° N, -6,6°–11,4° E]` : CH, IT, ES, AD, DE, BE, LU, NL, AT — pour une couture à 0 m avec le cadastre français), `EPSG:2975` (La Réunion 974, LiDAR HD), `EPSG:5490` (Guadeloupe 971 LiDAR HD, Martinique 972, Saint-Martin 978, Saint-Barthélemy 977), `EPSG:2972` (Guyane 973 & bande frontalière élargie +50 km BR/SR — `[1,45°–6,55° N, -55,30° à -50,90° W]`), `EPSG:4471` (Mayotte 976), `EPSG:4467` (Saint-Pierre-et-Miquelon 975, Zone libre uniquement). *(Nouvelle-Calédonie, Polynésie française et Wallis-et-Futuna sont hors couverture IGN Géoplateforme.)*

> **Note frontières** : Le **cadastre** et les **bâtiments BD TOPO®** restent limités au côté français. Hors France, le relief (Mapterhorn jusqu'à ~0,5–2 m, repli AWS Terrain, recalage vertical médian + fondu sur 10 px, bathymétrie neutralisée) et l'imagerie (100 % open-data par défaut : Mapterhorn Imagery / IGN SPOT 2025 / IGN España PNOA ; option activable *Imagerie frontalière HD Esri* ~0,5–1 m) assurent la continuité complète du massif.

---

## Nouveautés de la version 2.0

1. **Heightmaps 16 bits (`landscape_twinmotion/`)** : export PNG niveaux de gris 16 bits (`1009×1009`) du cœur HD et du grand contexte montagne pour créer un *Landscape* sculptable (herbe, neige, roche) dans Twinmotion, avec orthophoto, normal map et dimensions exactes `X / Y / Z`.
2. **Terrain de parcelle indépendant (`Terrain_Parcelle`)** : découpe exacte quad par quad sans fissure ni couture visible — 4 modes : *Séparé (masquable 1 clic)*, *Fusionné*, *Évidé (trou propre)* ou *Aplani (plateforme)* avec altitude cible IGN69 et talus/jupe déblai-remblai.
3. **Toitures complexes nettes & débords de toit** : segmentation **RANSAC multi-plans** (jusqu'à 6 plans + moindres carrés Huber) avec arêtes vives (`> 22°`), **débord de toit réglable** (`0 → 0,80 m`, défaut `0,45 m`) + planche de rive / sous-face (`Mat_Toits_Rives`), en préservant automatiquement les murs mitoyens.
4. **Bâtiments entiers & couronne LOD1 lointaine** : les bâtiments à cheval sur le bord du cœur HD ne sont plus tranchés (conservés entiers si leur centroïde est dedans lorsque le grand contexte est actif) ; couronne **`Batiments_Lointains`** en LOD1 jusqu'à `1,8 km` autour du cœur.
5. **Normal map résiduelle 50 cm intégrée** : détail micro-topographique issu du MNT LiDAR HD 50 cm encodé en espace tangent par rapport au maillage (sans doubler les pentes macro) pour un relief fin sans alourdir le GLB.
6. **BD ORTHO jusqu'en 4K / 6K + grand versant jusqu'à 20 km** : assemblage parallèle 2×2 tuiles pour les textures cœur `4096×4096` et `6144×6144`, grand contexte montagne réglable de `1` à **`20 km`** (densité de grille et ortho externe adaptées automatiquement jusqu'à `3K`), et harmonisation colorimétrique douce (YCbCr borné avec atténuation radiale) entre le cœur HD et le grand versant.
7. **Masques PNG (`masques_twinmotion/`) & repères arbres optionnels** : masques `1024×1024` alignés sur l'ortho HD (`routes`, `eau`, `canopée MNH`, `parcelle`). Option **`Arbres_Reperes`** (**désactivée par défaut**) générant des nœuds individuels instanciés (pivot au pied, vraie hauteur LiDAR) pour le *Replace Object* de Twinmotion.
8. **Façades alpines procédurales sobres** : mode `Façades alpines procédurales` (enduit, pierre alpine, bois mélèze avec ouvertures discrètes à l'échelle réelle, murs unis sur les petits abris `< 3,8 m`).
9. **Cache disque local IGN (`.cache/ign/`)** : cache LRU persistant (300 Mo max) réduisant les régénérations à ~2–3 s, avec compteur de hits et bouton *Vider*.
10. **Mode Zone libre** : sélection sans cadastre (voirie, piste de ski, alpage, projet multi-parcelles) par clic carré (`25 / 40 / 80 / 150 m`) ou tracé rectangle à la souris.
11. **Boutons Copier 1-clic** : copie directe depuis l'aperçu 3D de `lat, lon` (Soleil Twinmotion), `Lambert-93 + Z₀`, `IDU`, et `Hauteur Z Landscape`.

---

## Lancer sur Windows (sans Node.js ni Docker)

1. **Décompressez** complètement `Parcelle3D_France_DOMTOM_Frontieres_Windows.zip` dans un dossier simple (ex. `C:\Parcelle3D_Frontieres\`). Ne lancez pas directement depuis l'aperçu ZIP de Windows.
2. Assurez-vous d'avoir **Python 3.10 à 3.13** installé depuis [python.org](https://www.python.org/downloads/windows/) (cochez *Add python.exe to PATH*).
3. Double-cliquez sur **`Lancer_Parcelle3D.bat`**.
   - Au premier lancement, l'environnement local `.venv` et les dépendances Python sont installés automatiquement (~30–60 s).
   - L'application s'ouvre automatiquement dans votre navigateur sur `http://127.0.0.1:8000` (ou `8001`–`8005` si le port est occupé).
4. Pour quitter, fermez simplement la fenêtre noire du terminal.

### macOS / Linux

```bash
chmod +x lancer_parcelle3d.sh
./lancer_parcelle3d.sh
```

---

## Import dans Twinmotion (Windows)

1. Ouvrez **Import → + → Geometry** et choisissez le fichier `.glb`.
2. Réglez **Collapse** sur **`Keep hierarchy`** (indispensable pour garder tous les calques séparés et utiliser *Replace Object* sur `Arbres_Reperes`).
3. Laissez **Up Axis** sur **Auto** : 1 unité = 1 mètre, `+X` = Est, `+Y` = Haut (IGN69 relatif à `Z₀`), `-Z` = Nord.
4. Consultez `Guide_Import_Twinmotion.txt` inclus dans le **Pack `.ZIP`** pour les dimensions exactes du Landscape 16 bits et le remplacement des arbres repères.

---

## Architecture & sources IGN

- **Backend** : Python 3 / FastAPI (`server.py`), moteur modulaire dans `engine/` (`cache.py`, `ign_client.py`, `textures.py`, `geometry.py`, `buildings.py`, `glb_writer.py`, `pipeline.py`).
- **Frontend** : React 19, Vite 6, Tailwind CSS v4, Leaflet, Three.js — compilé dans `app_static/` (aucune installation Node.js requise côté utilisateur).
- **Données ouvertes IGN** (`data.geopf.fr`, sans clé API) :
  - `IGNF_LIDAR-HD_MNT`, `MNS`, `MNH` (50 cm)
  - `ELEVATION.ELEVATIONGRIDCOVERAGE.HIGHRES` (RGE ALTI® 1 m, contexte & repli)
  - `HR.ORTHOIMAGERY.ORTHOPHOTOS` (BD ORTHO® HR 20 cm)
  - `BDTOPO_V3:batiment`, `troncon_de_route`, `troncon_hydrographique`
  - `CADASTRALPARCELS.PARCELLAIRE_EXPRESS:parcelle` & `CADASTRALPARCELS.PARCELS`
  - Service de géocodage & géocodage inverse Géoplateforme

- **Données transfrontalières (sans clé API)** :
  - **Relief** : [Mapterhorn Terrain](https://mapterhorn.com/attribution) (WebP Terrarium lossless, données ouvertes agrégées jusqu'à ~0,5–2 m), repli AWS Terrain Tiles.
  - **Imagerie open-data (défaut)** : Mapterhorn Imagery (haute résolution en Suisse via swisstopo), `IGN SPOT 2025/2024` (1,5 m bande proche frontière), `IGN España PNOA` WMTS (25 cm nord Espagne élargi +50 km).
  - **Imagerie optionnelle** : Esri World Imagery (~0,5–1 m, case dédiée décochée par défaut — soumis aux CGU Esri, usage commercial non garanti).
  - **Géocodage étranger** : Photon (OpenStreetMap).

> **Attribution (obligatoire en cas de publication)** : *© IGN — Géoplateforme (Licence Ouverte 2.0) · © Mapterhorn (mapterhorn.com/attribution) · © IGN España PNOA (CC BY 4.0) · © Esri (si l'option Esri est activée).*

---

## Version hébergeable (sans serveur Python)

Le dossier **`dist_static/`** contient le build web autonome à déposer sur un hébergement Apache (o2switch/cPanel, par exemple). Il fonctionne côté navigateur, sans Python ni base de données. Les éditions locale et hébergeable partagent les mêmes sources React et les trois sections repliables du panneau gauche.

**Version en ligne : [https://parcelle3d.wemakedragons.fr/](https://parcelle3d.wemakedragons.fr/)**

### Déployer en FTP/SFTP

1. Installez un client FTP tel que **FileZilla Client** sur l’ordinateur.
2. Récupérez les paramètres FTP/SFTP auprès de votre hébergeur (hôte, identifiant, mot de passe et port). **Ne mettez jamais ces identifiants dans le dépôt GitHub.**
3. Connectez-vous au serveur et ouvrez le dossier web du domaine (souvent `public_html/`, `www/` ou le dossier racine indiqué par l’hébergeur). Pour installer dans un sous-dossier, créez par exemple `public_html/parcelle3d/`.
4. Sur l’ordinateur, ouvrez le dossier `dist_static/` du projet.
5. Téléversez **le contenu de `dist_static/`** — `index.html`, `assets/`, `.htaccess` et `LISEZ_MOI_o2switch.txt` — dans le dossier web distant. Ne téléversez pas le dossier `dist_static` lui-même si vous voulez que l’application s’ouvre à la racine du domaine.
6. Quand l’envoi est terminé, ouvrez le domaine dans un navigateur. Pour mettre à jour le site, remplacez les anciens fichiers et le dossier `assets/`, puis rechargez la page sans cache.

Avec cPanel, vous pouvez aussi utiliser **Gestionnaire de fichiers** pour téléverser une archive et l’extraire dans le dossier web cible. Affichez les fichiers cachés pour conserver `.htaccess`.

Pour régénérer le build après modification du frontend :

```bash
cd frontend
npm ci
npm run build:static
```

La sortie est écrite dans `dist_static/`. Après cette commande, recopiez dans ce dossier `.htaccess` et `LISEZ_MOI_o2switch.txt` s’ils ont été supprimés par le build. Le guide complet d’installation, de couverture et d’attribution est dans `dist_static/LISEZ_MOI_o2switch.txt`.

> Conservez les crédits des sources cartographiques lors de la publication ; voir « Architecture & sources IGN » ci-dessus et le guide de déploiement.
