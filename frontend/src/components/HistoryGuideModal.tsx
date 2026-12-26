import { Archive, Box, Download, Trash2, X } from 'lucide-react';
import { getGlbDownloadUrl, IS_STATIC, triggerGlbDownload, triggerZipDownload } from '../api';
import type { ExportMeta } from '../types';

interface HistoryGuideModalProps {
  mode: 'history' | 'guide' | null;
  exportsList: ExportMeta[];
  onClose: () => void;
  onLoadExport: (meta: ExportMeta) => void;
  onDeleteExport: (id: string) => void;
}

export function HistoryGuideModal({
  mode,
  exportsList,
  onClose,
  onLoadExport,
  onDeleteExport,
}: HistoryGuideModalProps) {
  if (!mode) return null;

  return (
    <div
      className="fixed inset-0 z-[1000] flex items-center justify-center bg-black/65 p-4 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        className="flex max-h-[84vh] w-full max-w-xl flex-col overflow-hidden rounded-2xl border border-[#2c3442] bg-[#141820] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-[#222936] px-5 py-3.5">
          <h3 className="text-sm font-semibold text-white">
            {mode === 'history' ? 'Historique des modèles générés' : 'Guide d’import Twinmotion (v2)'}
          </h3>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1 text-[#8d98aa] transition hover:bg-[#222936] hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="studio-scroll flex-1 overflow-y-auto p-5">
          {mode === 'history' ? (
            exportsList.length === 0 ? (
              <div className="py-10 text-center text-xs text-[#8d98aa]">
                Aucun modèle sauvegardé pour le moment.
              </div>
            ) : (
              <div className="space-y-2.5">
                {exportsList.map((item) => (
                  <div
                    key={item.id}
                    className="flex items-center justify-between gap-3 rounded-xl border border-[#242c39] bg-[#10141a] p-3"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-xs font-semibold text-white">{item.title}</span>
                        {item.version === '2.0' && (
                          <span className="shrink-0 rounded bg-[#2dd4bf]/15 px-1 py-0.2 text-[9px] font-semibold text-[#5eead4]">
                            v2
                          </span>
                        )}
                      </div>
                      <div className="font-mono-num mt-0.5 text-[10.5px] text-[#8995a8]">
                        {Math.round(item.parcel_area_m2).toLocaleString('fr-FR')} m² · {item.file_size_mb} Mo ·{' '}
                        {item.buildings.count_total} bât.
                        {(item.trees?.count ?? 0) > 0 ? ` · ${item.trees!.count} arbres` : ''} · {item.created_at}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => {
                          onLoadExport(item);
                          onClose();
                        }}
                        className="flex items-center gap-1 rounded-lg bg-[#2dd4bf]/16 px-2.5 py-1.5 text-[11px] font-medium text-[#99f6e4] transition hover:bg-[#2dd4bf]/25"
                      >
                        <Box className="h-3 w-3" />
                        Ouvrir
                      </button>
                      <a
                        href={getGlbDownloadUrl(item)}
                        download={item.filename}
                        onClick={(e) => {
                          if (IS_STATIC && !item.glb_url.startsWith('blob:')) {
                            e.preventDefault();
                            void triggerGlbDownload(item);
                          }
                        }}
                        title="Télécharger .GLB"
                        className="rounded-lg border border-[#2a3240] bg-[#181d26] p-1.5 text-[#cbd3df] hover:text-white"
                      >
                        <Download className="h-3.5 w-3.5" />
                      </a>
                      <a
                        href={IS_STATIC ? '#' : item.zip_url}
                        download={item.filename.replace(/\.glb$/i, '_Twinmotion.zip')}
                        onClick={(e) => {
                          if (IS_STATIC) {
                            e.preventDefault();
                            void triggerZipDownload(item);
                          }
                        }}
                        title="Télécharger .ZIP complet (GLB + Heightmaps 16 bits + Masques + Guide)"
                        className="rounded-lg border border-[#2a3240] bg-[#181d26] p-1.5 text-[#cbd3df] hover:text-white"
                      >
                        <Archive className="h-3.5 w-3.5" />
                      </a>
                      <button
                        type="button"
                        onClick={() => onDeleteExport(item.id)}
                        title="Supprimer"
                        className="rounded-lg p-1.5 text-[#778295] hover:bg-rose-950/40 hover:text-rose-300"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )
          ) : (
            <div className="space-y-4 text-xs leading-relaxed text-[#c6ceda]">
              <div>
                <h4 className="mb-1.5 font-semibold text-white">1. Import direct du .GLB (recommandé)</h4>
                <ol className="list-decimal space-y-1 pl-4 text-[#b3bccb]">
                  <li>
                    Twinmotion → <strong className="text-white">Import → + → Geometry</strong> → sélectionnez le <code className="rounded bg-[#1e2531] px-1">.glb</code>.
                  </li>
                  <li>
                    Choisissez <strong className="text-white">Collapse : Keep hierarchy</strong> pour conserver tous les calques séparés (<code className="rounded bg-[#1e2531] px-1">Terrain_Coeur_HD</code>, <code className="rounded bg-[#1e2531] px-1">Terrain_Parcelle</code>, <code className="rounded bg-[#1e2531] px-1">Terrain_Contexte</code>, <code className="rounded bg-[#1e2531] px-1">Batiments_Voisins</code>, <code className="rounded bg-[#1e2531] px-1">Batiments_Parcelle</code>, <code className="rounded bg-[#1e2531] px-1">Batiments_Lointains</code>, <code className="rounded bg-[#1e2531] px-1">Arbres_Reperes</code>).
                  </li>
                  <li>
                    Laissez <strong className="text-white">Up Axis : Auto</strong>. Le modèle arrive à l’échelle exacte 1:1 en mètres, centré sur la parcelle à Y = 0, Nord vers -Z, avec la normal map 50 cm intégrée.
                  </li>
                </ol>
              </div>

              <div className="border-t border-[#222936] pt-3">
                <h4 className="mb-1.5 font-semibold text-white">2. Remplacer les arbres repères (Replace Object)</h4>
                <p className="text-[#b3bccb]">
                  Si vous cochez <strong className="text-white">Repères arbres (MNH)</strong>, chaque arbre détecté au LiDAR est un nœud distinct sous <code className="rounded bg-[#1e2531] px-1">Arbres_Reperes</code>, pivot au pied, à sa vraie hauteur :
                </p>
                <ol className="mt-1 list-decimal space-y-1 pl-4 text-[#b3bccb]">
                  <li>Dépliez <code className="rounded bg-[#1e2531] px-1">Arbres_Reperes</code> et sélectionnez ses enfants.</li>
                  <li>Clic droit → <strong className="text-white">Replace object</strong>.</li>
                  <li>Glissez 2 à 3 essences (épicéa, mélèze, pin) puis cliquez sur <strong className="text-white">Start replacement</strong>.</li>
                </ol>
              </div>

              <div className="border-t border-[#222936] pt-3">
                <h4 className="mb-1.5 font-semibold text-white">3. Contenu du pack .ZIP (Landscape & masques)</h4>
                <ul className="list-disc space-y-1 pl-4 text-[#b3bccb]">
                  <li>
                    <code className="rounded bg-[#1e2531] px-1 text-[#99f6e4]">landscape_twinmotion/</code> : heightmaps <strong className="text-white">PNG 16 bits</strong> (1009×1009) cœur HD &amp; contexte pour importer un <em>Landscape</em> sculptable (herbe/neige/roche), avec les dimensions exactes X/Y/Z dans le panneau info 3D et le guide texte.
                  </li>
                  <li>
                    <code className="rounded bg-[#1e2531] px-1 text-[#fed7aa]">masques_twinmotion/</code> : <code className="rounded bg-[#1e2531] px-1">masque_routes.png</code>, <code className="rounded bg-[#1e2531] px-1">masque_eau.png</code>, <code className="rounded bg-[#1e2531] px-1">masque_canopee.png</code> (MNH hors bâti) et <code className="rounded bg-[#1e2531] px-1">masque_parcelle.png</code> alignés sur l’ortho HD.
                  </li>
                  <li>
                    <strong className="text-white">Boutons Copier 1-clic :</strong> ouvrez la fiche en haut à gauche de l’aperçu 3D pour copier <code className="rounded bg-[#1e2531] px-1">lat, lon</code> (Soleil), coordonnées projetées (Lambert-93 / UTM) + Z₀, IDU ou la hauteur Z Landscape.
                  </li>
                </ul>
              </div>

              <div className="border-t border-[#222936] pt-3">
                <h4 className="mb-1.5 font-semibold text-white">4. Sources & licences IGN (gratuites)</h4>
                <p className="text-[11px] text-[#94a0b2]">
                  Données issues de la Géoplateforme IGN (<code className="text-[#cbd3df]">data.geopf.fr</code>, sans clé API) : LiDAR HD MNT/MNS/MNH (50 cm), RGE ALTI® (1 m), BD ORTHO® HR (20 cm, jusqu’à 6K), BD TOPO® V3 (bâti, routes, hydro) et Parcellaire Express.{' '}
                  {IS_STATIC
                    ? 'Calcul 100 % local dans votre navigateur (Web Worker) avec cache IndexedDB jusqu’à 300 Mo pour des régénérations quasi instantanées.'
                    : 'Cache local disque jusqu’à 300 Mo pour des régénérations quasi instantanées.'}{' '}
                  Mention : <em>© IGN — Licence Ouverte 2.0</em>.
                </p>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
