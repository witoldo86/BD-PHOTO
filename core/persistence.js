// ============================================================
// Persistance — sauvegarde automatique (IndexedDB) + export/import
// ============================================================

import { eventBus } from './eventBus.js';

// ------------------------------------------------------------
// Base IndexedDB
// ------------------------------------------------------------
const DEFAULT_PROJECT_ID = 'default';
const DEFAULT_PROJECT_NAME = 'Projet par défaut';

const db = new Dexie('atelier-bd');

// Version 1 (conservée pour comprendre l'historique — ne pas modifier)
db.version(1).stores({
  saves: 'id',
  assets: 'id, name'
});

// Version 2 : ajout de projectId sur les assets, plusieurs entrées dans saves
db.version(2).stores({
  saves: 'id, name, updatedAt',
  assets: 'id, name, projectId'
}).upgrade(async (tx) => {
  console.log('[persistence] migration vers la version 2…');

  // 1) Tous les assets existants reçoivent projectId = DEFAULT_PROJECT_ID
  const assetsTable = tx.table('assets');
  await assetsTable.toCollection().modify(asset => {
    if (!asset.projectId) asset.projectId = DEFAULT_PROJECT_ID;
  });

  // 2) L'ancienne entrée 'current' dans saves devient le projet "Défaut"
  const savesTable = tx.table('saves');
  const oldCurrent = await savesTable.get('current');
  if (oldCurrent && oldCurrent.data) {
    await savesTable.put({
      id: DEFAULT_PROJECT_ID,
      name: DEFAULT_PROJECT_NAME,
      data: oldCurrent.data,
      createdAt: oldCurrent.updatedAt || Date.now(),
      updatedAt: oldCurrent.updatedAt || Date.now()
    });
    await savesTable.delete('current');
    console.log('[persistence] projet « Défaut » créé à partir de l\'ancienne sauvegarde.');
  }

  console.log('[persistence] migration terminée.');
});

// ------------------------------------------------------------
// Conversions Blob ↔ dataURL ↔ Blob
// ------------------------------------------------------------
function blobToDataURL(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

function dataURLToBlob(dataURL) {
  const [meta, b64] = dataURL.split(',');
  const mime = meta.match(/:(.*?);/)[1];
  const bin = atob(b64);
  const arr = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
  return new Blob([arr], { type: mime });
}

async function urlToBlob(url) {
  const r = await fetch(url);
  return r.blob();
}

// ------------------------------------------------------------
// Persistance
// ------------------------------------------------------------
export const Persistence = {
  store: null,
  _dirty: false,
  _intervalId: null,
  _saveDelay: 30000,

  _currentProjectId: DEFAULT_PROJECT_ID,

  // ----------------------------------------------------------
  // Projet courant
  // ----------------------------------------------------------
  getCurrentProjectId() {
    return this._currentProjectId;
  },

  // ----------------------------------------------------------
  // Page courante
  // ----------------------------------------------------------
  getCurrentPageId() {
    return this.store ? this.store.getState().currentPageId : null;
  },

  // ----------------------------------------------------------
  // Liste des pages de l'histoire courante
  // ----------------------------------------------------------
  listPages() {
    if (!this.store) return [];
    const pages = this.store.getState().pages || [];
    return pages
      .map(p => ({
        id: p.id,
        name: p.name || 'Sans titre',
        order: p.order ?? 0,
        casesCount: p.cases?.length || 0
      }))
      .sort((a, b) => a.order - b.order);
  },

  // ----------------------------------------------------------
  // Crée une nouvelle page vierge
  // ----------------------------------------------------------
  async createPage(name = null) {
    if (!this.store) return null;

    const pages = this.store.getState().pages || [];
    const newOrder = pages.reduce((max, p) => Math.max(max, p.order ?? 0), -1) + 1;
    const defaultName = name || `Page ${pages.length + 1}`;

const newPage = {
  id: crypto.randomUUID(),
  name: defaultName,
  order: newOrder,
  format: 'A4',
  orientation: 'portrait',
  widthCm: 21,
  heightCm: 29.7,
  resolution: 200,
  margins: { top: 1, right: 1, bottom: 1, left: 1 },
  marginStrokeWidth: 1,
  guides: { vertical: [], horizontal: [] },   // ← NOUVEAU
  cases: [],
  texts: []
};

    this.store.update(s => {
      s.pages.push(newPage);
      s.currentPageId = newPage.id;
    });

    this._dirty = true;
    console.log('[persistence] page créée :', newPage.id, '(', defaultName, ')');
    return newPage.id;
  },

  // ----------------------------------------------------------
  // Ouvre une page
  // ----------------------------------------------------------
  async openPage(pageId) {
    if (!this.store) return false;
    const pages = this.store.getState().pages || [];
    const page = pages.find(p => p.id === pageId);
    if (!page) {
      console.warn('[persistence] page introuvable :', pageId);
      return false;
    }
    this.store.update(s => {
      s.currentPageId = pageId;
      s.ui.activeCaseId = null;
    });
    this._dirty = true;
    console.log('[persistence] page ouverte :', pageId, '(', page.name, ')');
    return true;
  },

  // ----------------------------------------------------------
  // Renomme une page
  // ----------------------------------------------------------
  async renamePage(pageId, newName) {
    if (!this.store || !newName) return false;
    const pages = this.store.getState().pages || [];
    const page = pages.find(p => p.id === pageId);
    if (!page) {
      console.warn('[persistence] page introuvable pour renommage :', pageId);
      return false;
    }
    this.store.update(() => {
      page.name = newName;
    });
    this._dirty = true;
    console.log('[persistence] page renommée :', pageId, '→', newName);
    return true;
  },

  // ----------------------------------------------------------
  // Supprime une page
  // ----------------------------------------------------------
  async deletePage(pageId) {
    if (!this.store) return false;
    const pages = this.store.getState().pages || [];
    const page = pages.find(p => p.id === pageId);
    if (!page) {
      console.warn('[persistence] page introuvable pour suppression :', pageId);
      return false;
    }
    if (pages.length <= 1) {
      console.warn('[persistence] impossible de supprimer la dernière page');
      return false;
    }

    const wasCurrent = this.store.getState().currentPageId === pageId;

    this.store.update(s => {
      s.pages = s.pages.filter(p => p.id !== pageId);
      s.pages.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
      s.pages.forEach((p, i) => { p.order = i; });
    });

    if (wasCurrent) {
      const remaining = this.store.getState().pages;
      if (remaining.length > 0) {
        const oldOrder = page.order ?? 0;
        const target = remaining.find(p => (p.order ?? 0) >= oldOrder) || remaining[remaining.length - 1];
        this.store.update(s => {
          s.currentPageId = target.id;
          s.ui.activeCaseId = null;
        });
      } else {
        await this.createPage('Page 1');
      }
    }

    this._dirty = true;
    console.log('[persistence] page supprimée :', pageId, '(', page.name, ')');
    return true;
  },

  // ----------------------------------------------------------
  // Réordonne une page (swap d'une position, boutons ← →)
  // ----------------------------------------------------------
  async reorderPage(pageId, direction) {
    if (!this.store) return false;
    const pages = [...(this.store.getState().pages || [])];
    pages.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    const idx = pages.findIndex(p => p.id === pageId);
    if (idx === -1) return false;
    const swapIdx = idx + direction;
    if (swapIdx < 0 || swapIdx >= pages.length) return false;

    const a = pages[idx];
    const b = pages[swapIdx];
    const tmp = a.order;
    a.order = b.order;
    b.order = tmp;

    this.store.update(s => {
      s.pages = [...s.pages];
    });
    this._dirty = true;
    console.log('[persistence] page réordonnée :', pageId, 'direction', direction);
    return true;
  },

  // ----------------------------------------------------------
  // Réordonne TOUTES les pages d'un coup (drag & drop dans la
  // modale Pages). Prend un tableau d'IDs dans le nouvel ordre
  // souhaité. Les pages absentes du tableau gardent leur ordre
  // relatif, à la fin (sécurité anti-perte).
  // ----------------------------------------------------------
  async reorderPages(newOrderIds) {
    if (!this.store) return false;
    if (!Array.isArray(newOrderIds) || newOrderIds.length === 0) return false;

    const current = this.store.getState().pages || [];
    const currentIds = new Set(current.map(p => p.id));

    // Vérifie que tous les IDs fournis existent bien. Si un ID
    // inconnu traîne (bug du drag côté UI, page supprimée entre
    // deux renders), on refuse plutôt que de corrompre l'ordre.
    const unknown = newOrderIds.filter(id => !currentIds.has(id));
    if (unknown.length) {
      console.warn('[persistence] reorderPages : IDs inconnus ignorés', unknown);
      return false;
    }

    // Ajoute à la fin les pages non mentionnées dans newOrderIds,
    // dans leur ordre actuel. Ça évite qu'une page disparaisse
    // visuellement si l'UI a un bug (mieux vaut un ordre imparfait
    // qu'une page fantôme).
    const missing = current
      .filter(p => !newOrderIds.includes(p.id))
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
      .map(p => p.id);
    const finalOrder = [...newOrderIds, ...missing];

    this.store.update(s => {
      // On reconstruit le tableau dans l'ordre demandé, puis on
      // réapplique order = index. Comme les objets page sont
      // mutés en place, il suffit de changer leur .order.
      const byId = new Map(s.pages.map(p => [p.id, p]));
      const reordered = finalOrder.map(id => byId.get(id)).filter(Boolean);
      reordered.forEach((p, i) => { p.order = i; });
      s.pages = reordered;
    });

    this._dirty = true;
    console.log('[persistence] pages réordonnées :', finalOrder.length, 'pages');
    return true;
  },

  // ----------------------------------------------------------
  // Liste tous les projets
  // ----------------------------------------------------------
  async listProjects() {
    try {
      const rows = await db.saves.toArray();
      return rows
        .map(r => ({
          id: r.id,
          name: r.name || 'Sans titre',
          updatedAt: r.updatedAt || 0,
          createdAt: r.createdAt || 0
        }))
        .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    } catch (err) {
      console.error('[persistence] erreur listProjects :', err);
      return [];
    }
  },

    // ----------------------------------------------------------
  // Charge les données d'un projet + ses assets en dataURL,
  // pour construire une prévisualisation (miniature de la page 1).
  // Utilisé par la modale "Projets en cours" (bouton œil).
  // ----------------------------------------------------------
  async getProjectPreview(projectId) {
    if (!projectId) return null;
    try {
      const row = await db.saves.get(projectId);
      if (!row || !row.data) return null;

      const assetsRows = await db.assets
        .where('projectId').equals(projectId)
        .toArray();

      const assetsMap = {};
      for (const a of assetsRows) {
        let dataURL = null;
        if (a.blob) {
          dataURL = await blobToDataURL(a.blob);
        } else if (a.dataURL) {
          dataURL = a.dataURL;
        }
        if (dataURL) {
          assetsMap[a.id] = { dataURL };
        }
      }

      return { data: row.data, assetsMap };
    } catch (err) {
      console.error('[persistence] erreur getProjectPreview :', err);
      return null;
    }
  },

  // ----------------------------------------------------------
  // Vérifie si un projet est vide au sens "aucune case et aucun
  // texte sur aucune page". Les réglages (format, marges, guides)
  // ne comptent pas : un projet avec une page vierge est vide.
  // Prend directement l'objet `data` (contenu de row.data), pas
  // le row complet. Retourne true si vide.
  // ----------------------------------------------------------
  _isDataEmpty(data) {
    if (!data) return true;
    const pages = data.pages || (data.page ? [data.page] : []);
    for (const page of pages) {
      if ((page.cases?.length || 0) > 0) return false;
      if ((page.texts?.length || 0) > 0) return false;
    }
    return true;
  },

  // ----------------------------------------------------------
  // Crée un nouveau projet
  // ----------------------------------------------------------
  async createProject(name = 'Nouveau projet') {
    try {
      if (this.store) {
        await this.save();
      }

      const newId = crypto.randomUUID();
      const now = Date.now();

      // === Étape 1 : nettoyage du projet courant s'il est vide ===
      // Si l'utilisateur quitte un brouillon sans avoir rien dessiné,
      // on le supprime avant de créer le nouveau : pas d'accumulation
      // de projets vides quand on enchaîne les "Nouveau projet".
      //
      // Suppression directe des données (pas via deleteProject() qui
      // déclencherait une bascule vers un autre projet ou créerait un
      // "Sans titre" : on va de toute façon créer le nouveau juste
      // après, donc ces comportements seraient contre-productifs).
      if (this._currentProjectId) {
        try {
          const currentRow = await db.saves.get(this._currentProjectId);
          if (currentRow && this._isDataEmpty(currentRow.data)) {
            console.log('[persistence] projet courant vide, suppression avant création du nouveau');
            const assetsToDelete = await db.assets
              .where('projectId').equals(this._currentProjectId)
              .toArray();
            for (const a of assetsToDelete) {
              await db.assets.delete(a.id);
            }
            await db.saves.delete(this._currentProjectId);
            this._currentProjectId = null;
            this._dirty = false;
          }
        } catch (e) {
          // Si le nettoyage échoue pour une raison quelconque, on
          // continue quand même : mieux vaut créer le nouveau projet
          // que bloquer l'utilisateur.
          console.warn('[persistence] erreur nettoyage projet vide', e);
        }
      }

      // === Étape 2 : limite de 10 projets NON-VIDES ===
      // Les projets vides ne comptent pas dans la limite : ils ne
      // représentent pas de "travail en cours", donc pas de raison
      // de les inclure. On charge tous les rows complets (avec data)
      // en une seule requête, triés par updatedAt DESC comme
      // listProjects() — le plus ancien est en dernière position.
      //
      // Note : comme this.save() vient de rafraîchir l'updatedAt du
      // projet COURANT, celui-ci ne sera jamais le plus ancien → pas
      // de risque de supprimer ce qu'on est en train de faire.
      const allRows = await db.saves.toArray();
      allRows.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      const nonEmptyRows = allRows.filter(r => !this._isDataEmpty(r.data));

      if (nonEmptyRows.length >= 10) {
        const oldest = nonEmptyRows[nonEmptyRows.length - 1];
        if (oldest && oldest.id !== this._currentProjectId) {
          console.log('[persistence] limite de 10 projets non vides atteinte, suppression du plus ancien :', oldest.name);
          await this.deleteProject(oldest.id);
        } else {
          // Cas rarissime : tous les projets auraient le même
          // updatedAt (horloge système figée, tests…). On refuse
          // la suppression pour ne pas risquer de supprimer le
          // projet courant.
          console.warn('[persistence] limite de 10 atteinte mais le plus ancien est le projet courant — création quand même.');
        }
      }

const newPage = {
  id: crypto.randomUUID(),
  name: 'Page 1',
  order: 0,
  format: 'A4',
  orientation: 'portrait',
  widthCm: 21,
  heightCm: 29.7,
  resolution: 200,
  margins: { top: 1, right: 1, bottom: 1, left: 1 },
  marginStrokeWidth: 1,
  guides: { vertical: [], horizontal: [] },   // ← NOUVEAU
  cases: [],
  texts: []                                    // ← NOUVEAU (oubli corrigé)
};

const initialBoxes = [
  { id: crypto.randomUUID(), name: "Créées pour l'histoire", type: 'auto', system: true },
  { id: crypto.randomUUID(), name: "Boîte 1", type: 'custom', system: false },
  { id: crypto.randomUUID(), name: "Boîte 2", type: 'custom', system: false }
];

const initialState = {
  version: '1.0',
  meta: { title: name, author: '', created: now, modified: now },
  pages: [newPage],
  currentPageId: newPage.id,
  boxes: initialBoxes,
  ui: {
    activeSpace: 'planche',
    activeCaseId: null,
    activeAssetId: null
  },
  assetRefs: []
};

      await db.saves.put({
        id: newId,
        name: name,
        data: initialState,
        createdAt: now,
        updatedAt: now
      });

      this._currentProjectId = newId;

if (this.store) {
  this.store.update(s => {
    s.meta = initialState.meta;
    s.pages = initialState.pages;
    s.currentPageId = initialState.currentPageId;
    s.ui = initialState.ui;
    s.assets = [];
    s.boxes = initialState.boxes.map(b => ({ ...b }));
    delete s.page;
  });
}

      this._dirty = false;
      console.log('[persistence] projet créé :', newId, '(', name, ')');
      return newId;
    } catch (err) {
      console.error('[persistence] erreur createProject :', err);
      throw err;
    }
  },

  // ----------------------------------------------------------
  // Ouvre un projet existant
  // ----------------------------------------------------------
  async openProject(id) {
    if (!id) return false;
    if (id === this._currentProjectId) return true;

    try {
      if (this.store) {
        await this.save();
      }

      const row = await db.saves.get(id);
      if (!row || !row.data) {
        console.warn('[persistence] projet introuvable :', id);
        return false;
      }

      const data = row.data;

      // Les métadonnées "légères" (dont boxId) sont dans data.assetRefs,
      // sauvegardées à chaque save(). On les indexe pour les réappliquer
      // aux blobs reconstruits ci-dessous. On ne peut PAS les lire depuis
      // db.assets : cette table n'est réécrite que si le blob change
      // (cf. _blobDirty), donc un simple déplacement d'image entre boîtes
      // n'y mettrait pas à jour le boxId.
      const refsById = new Map(
        (data.assetRefs || []).map(r => [r.id, r])
      );

      const assetsRows = await db.assets
        .where('projectId').equals(id)
        .toArray();

      const assets = [];
      for (const a of assetsRows) {
        let src = null;
        if (a.blob) {
          src = URL.createObjectURL(a.blob);
        } else if (a.dataURL) {
          const b = dataURLToBlob(a.dataURL);
          src = URL.createObjectURL(b);
        }
        const ref = refsById.get(a.id);
        assets.push({
          id: a.id,
          name: a.name,
          // Priorité : assetRefs (source de vérité pour les métas).
          // Fallback sur db.assets uniquement si assetRefs absent
          // (très vieux projet ou import partiel).
          boxId: ref ? (ref.boxId ?? null) : (a.boxId ?? null),
          genre: a.genre ?? null,
          tags: a.tags || [],
          src: src,
          currentSrc: src,
          variantOf: a.variantOf ?? null,
          variants: a.variants || [],
          usageCount: a.usageCount || 0,
          source: a.source || 'import',
          created: a.created || Date.now(),
          modified: a.modified || Date.now()
        });
      }

      this._currentProjectId = id;
      if (this.store) {
        this.store.update(s => {
          s.meta = data.meta || s.meta;

          if (data.pages && Array.isArray(data.pages)) {
            s.pages = data.pages;
            s.currentPageId = data.currentPageId
              || (data.pages[0] ? data.pages[0].id : null);
            delete s.page;
          } else if (data.page) {
            const oldPage = data.page;
            if (!oldPage.id) oldPage.id = crypto.randomUUID();
            if (!oldPage.name) oldPage.name = 'Page 1';
            if (oldPage.order === undefined) oldPage.order = 0;
            s.pages = [oldPage];
            s.currentPageId = oldPage.id;
            delete s.page;
          }

          s.ui = data.ui || s.ui;
          s.boxes = data.boxes || null;   // null → sera initialisé par _migrateIfNeeded
          s.assets = assets;
        });
      }

      this._dirty = false;
      console.log('[persistence] projet ouvert :', id, '(', row.name, ')');
      return true;
    } catch (err) {
      console.error('[persistence] erreur openProject :', err);
      return false;
    }
  },

  // ----------------------------------------------------------
  // Renomme un projet
  // ----------------------------------------------------------
  async renameProject(id, newName) {
    if (!id || !newName) return false;
    try {
      const row = await db.saves.get(id);
      if (!row) {
        console.warn('[persistence] projet introuvable pour renommage :', id);
        return false;
      }
      await db.saves.put({
        ...row,
        name: newName,
        updatedAt: Date.now()
      });
      console.log('[persistence] projet renommé :', id, '→', newName);

      if (id === this._currentProjectId && this.store) {
        this.store.update(s => {
          s.meta.title = newName;
        });
      }

      return true;
    } catch (err) {
      console.error('[persistence] erreur renameProject :', err);
      return false;
    }
  },

  async renameCurrentProject(newName) {
    return this.renameProject(this._currentProjectId, newName);
  },

  // ----------------------------------------------------------
  // Supprime un projet
  // ----------------------------------------------------------
  async deleteProject(id) {
    if (!id) return false;

    try {
      const row = await db.saves.get(id);
      if (!row) {
        console.warn('[persistence] projet introuvable pour suppression :', id);
        return false;
      }

      const isCurrent = id === this._currentProjectId;
      if (isCurrent) {
        this._dirty = false;
        this._currentProjectId = null;
      }

      const assetsToDelete = await db.assets
        .where('projectId').equals(id)
        .toArray();
      for (const a of assetsToDelete) {
        await db.assets.delete(a.id);
      }

      await db.saves.delete(id);
      console.log('[persistence] projet supprimé :', id, '(', row.name, ')');

      if (isCurrent) {
        const remaining = await db.saves.toArray();

        if (remaining.length > 0) {
          remaining.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
          const next = remaining[0];
          console.log('[persistence] projet courant supprimé, bascule sur :', next.id, '(', next.name, ')');
          await this.openProject(next.id);
        } else {
          console.log('[persistence] dernier projet supprimé, création d\'un projet « Sans titre ».');
          await this.createProject('Sans titre');
        }
      }

      return true;
    } catch (err) {
      console.error('[persistence] erreur deleteProject :', err);
      return false;
    }
  },

  // ----------------------------------------------------------
  // Initialisation
  // ----------------------------------------------------------
  init(store) {
    this.store = store;

    store.subscribe(() => { this._dirty = true; });
    eventBus.on('store:silent-changed', () => { this._dirty = true; });

    this._intervalId = setInterval(() => {
      if (this._dirty) this.save();
    }, this._saveDelay);

    window.addEventListener('beforeunload', () => {
      if (this._dirty) this.save();
    });

    this._wireUI();
  },

  // ----------------------------------------------------------
  // Chargement au démarrage
  // ----------------------------------------------------------
  async load() {
    try {
      const allProjects = await db.saves.toArray();

      if (allProjects.length === 0) {
        console.log('[persistence] aucun projet en base, création d\'un projet « Sans titre ».');
        await this.createProject('Sans titre');
        return true;
      }

      const nonEmptyProjects = allProjects.filter(p => {
        const pages = p.data?.pages || (p.data?.page ? [p.data.page] : []);
        const cases = pages.reduce((sum, pg) => sum + (pg.cases?.length || 0), 0);
        const assets = p.data?.assetRefs?.length || 0;
        return cases > 0 || assets > 0;
      });

      let row = allProjects.find(p => p.id === this._currentProjectId);

      if (!row || !row.data) {
        if (nonEmptyProjects.length > 0) {
          nonEmptyProjects.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
          row = nonEmptyProjects[0];
        } else {
          allProjects.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
          row = allProjects[0];
        }
        this._currentProjectId = row.id;
      }

      const data = row.data;

      const assetsRows = await db.assets
        .where('projectId').equals(this._currentProjectId)
        .toArray();
      const allAssets = assetsRows.length > 0
        ? assetsRows
        : await db.assets.toArray();
      const assets = [];

      for (const a of assetsRows) {
        let src = null;
        if (a.blob) {
          src = URL.createObjectURL(a.blob);
        } else if (a.dataURL) {
          const b = dataURLToBlob(a.dataURL);
          src = URL.createObjectURL(b);
        }

        assets.push({
          id: a.id,
          name: a.name,
          genre: a.genre ?? null,
          tags: a.tags || [],
          src: src,
          currentSrc: src,
          variantOf: a.variantOf ?? null,
          variants: a.variants || [],
          usageCount: a.usageCount || 0,
          source: a.source || 'import',
          created: a.created || Date.now(),
          modified: a.modified || Date.now()
        });
      }

      this.store.update(s => {
        s.meta = data.meta || s.meta;

        if (data.pages && Array.isArray(data.pages)) {
          s.pages = data.pages;
          s.currentPageId = data.currentPageId
            || (data.pages[0] ? data.pages[0].id : null);
          delete s.page;
        } else if (data.page) {
          const oldPage = data.page;
          if (!oldPage.id) oldPage.id = crypto.randomUUID();
          if (!oldPage.name) oldPage.name = 'Page 1';
          if (oldPage.order === undefined) oldPage.order = 0;
          s.pages = [oldPage];
          s.currentPageId = oldPage.id;
          delete s.page;
          console.log('[persistence] ancien format migré en multi-pages.');
        }

s.ui = data.ui || s.ui;
s.boxes = data.boxes || null;
s.assets = assets;
      });

      this._currentProjectId = row.id;

      this._dirty = false;
      console.log('[persistence] projet chargé,', assets.length, 'asset(s)');
      return true;
    } catch (err) {
      console.error('[persistence] erreur au chargement :', err);
      return false;
    }
  },

  // ----------------------------------------------------------
  // Sauvegarde
  // ----------------------------------------------------------
  async save() {
    if (!this.store) return;

    // Guard : pas de projet courant = rien à sauvegarder.
    // Ce cas se produit transitoirement dans deleteProject() :
    // l'ID courant est mis à null avant d'appeler openProject()
    // sur le projet suivant, et openProject() appelle save() en
    // début de traitement. Sans ce guard, db.saves.get(null)
    // lève "Invalid argument to Table.get()".
    //
    // Le cas se produit aussi dans deleteProject() quand on
    // supprime le DERNIER projet : createProject('Sans titre')
    // est appelé avec _currentProjectId = null.
    if (!this._currentProjectId) {
      return;
    }

    const state = this.store.getState();

    try {
      const projectData = {
        version: state.version,
        meta: JSON.parse(JSON.stringify(state.meta)),
        pages: JSON.parse(JSON.stringify(state.pages || [])),
        currentPageId: state.currentPageId || null,
        ui: JSON.parse(JSON.stringify(state.ui)),
        // On persiste les boîtes de rangement (nom, type, system…).
        // Sans cette ligne, openProject() retrouvait data.boxes=null
        // et _migrateIfNeeded() recréait des boîtes vides à chaque
        // rechargement, en perdant les boîtes custom de l'utilisateur.
        boxes: JSON.parse(JSON.stringify(state.boxes || [])),
        assetRefs: state.assets.map(a => ({
          id: a.id,
          name: a.name,
          // Identifiant de la boîte de rangement de l'image
          // (null = "Images à classer"). Persisté ici pour que la
          // relecture puisse le réappliquer même quand le blob
          // n'a pas changé (et donc n'est pas réécrit dans db.assets).
          boxId: a.boxId ?? null,
          genre: a.genre,
          tags: a.tags,
          variantOf: a.variantOf,
          variants: a.variants,
          usageCount: a.usageCount,
          source: a.source,
          created: a.created,
          modified: a.modified
        }))
      };

      const existingSave = await db.saves.get(this._currentProjectId);

      if (!existingSave) {
        console.warn('[persistence] save() ignoré : le projet', this._currentProjectId, 'n\'existe pas en base.');
        return;
      }

      await db.saves.put({
        id: this._currentProjectId,
        name: existingSave.name || 'Projet',
        data: projectData,
        createdAt: existingSave.createdAt || Date.now(),
        updatedAt: Date.now()
      });

      const projectAssets = await db.assets
        .where('projectId').equals(this._currentProjectId)
        .toArray();
      const existingIds = new Set(projectAssets.map(a => a.id));
      const stateIds = new Set(state.assets.map(a => a.id));

      for (const id of existingIds) {
        if (!stateIds.has(id)) {
          await db.assets.delete(id);
        }
      }

      for (const a of state.assets) {
        // On ne ré-enregistre un asset existant que si son blob a changé
        // (ex : "Remplacer l'originale" dans Retouche). Sinon on l'ignore
        // pour ne pas re-télécharger tous les blobs à chaque sauvegarde.
        if (existingIds.has(a.id) && !a._blobDirty) continue;
        if (!a.src || !a.src.startsWith('blob:')) continue;

        try {
          const blob = await urlToBlob(a.src);
          await db.assets.put({
            id: a.id,
            name: a.name,
            projectId: this._currentProjectId,
            // boxId stocké aussi dans la table assets : c'est redondant
            // avec assetRefs, mais ça évite qu'une image fraîchement
            // importée se retrouve temporairement sans boîte si
            // quelqu'un lisait db.assets directement (debug, migration).
            boxId: a.boxId ?? null,
            genre: a.genre ?? null,
            tags: a.tags || [],
            variantOf: a.variantOf ?? null,
            variants: a.variants || [],
            usageCount: a.usageCount || 0,
            source: a.source || 'import',
            created: a.created || Date.now(),
            modified: a.modified || Date.now(),
            blob: blob
          });
          a._blobDirty = false;
        } catch (e) {
          console.warn('[persistence] impossible de sauvegarder l\'asset', a.id, e);
        }
      }

      this._dirty = false;
      console.log('[persistence] projet sauvegardé');
    } catch (err) {
      console.error('[persistence] erreur de sauvegarde :', err);
    }
  },

  // ----------------------------------------------------------
  // Export JSON
  // ----------------------------------------------------------
  async exportToFile() {
    if (!this.store) return;
    const state = this.store.getState();

    const assetsOut = [];
    for (const a of state.assets) {
      if (!a.src) continue;
      try {
        let dataURL;
        if (a.src.startsWith('blob:')) {
          const blob = await urlToBlob(a.src);
          dataURL = await blobToDataURL(blob);
        } else {
          dataURL = a.src;
        }
        assetsOut.push({
          id: a.id,
          name: a.name,
          genre: a.genre ?? null,
          tags: a.tags || [],
          variantOf: a.variantOf ?? null,
          variants: a.variants || [],
          usageCount: a.usageCount || 0,
          source: a.source || 'import',
          created: a.created || Date.now(),
          modified: a.modified || Date.now(),
          dataURL: dataURL
        });
      } catch (e) {
        console.warn('[persistence] export : impossible de lire', a.id, e);
      }
    }

    const project = {
      format: 'atelier-bd-project',
      version: state.version,
      meta: state.meta,
      pages: state.pages,
      currentPageId: state.currentPageId,
      ui: state.ui,
      assets: assetsOut
    };
    const json = JSON.stringify(project);
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);

    const a = document.createElement('a');
    a.href = url;
    a.download = (state.meta.title || 'projet').replace(/[^\w-]/g, '_') + '.json';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  },

  // ----------------------------------------------------------
  // Import JSON
  // ----------------------------------------------------------
async importFromFile(file) {
        try {
          const text = await file.text();
      const project = JSON.parse(text);

      if (!project || project.format !== 'atelier-bd-project') {
        alert('Fichier non reconnu. Il doit s\'agir d\'un projet Atelier BD.');
        return false;
      }

      const assets = [];
      for (const a of project.assets || []) {
        let src = null;
        if (a.dataURL) {
          const blob = dataURLToBlob(a.dataURL);
          src = URL.createObjectURL(blob);
        }
        assets.push({
          id: a.id,
          name: a.name,
          genre: a.genre ?? null,
          tags: a.tags || [],
          src: src,
          currentSrc: src,
          variantOf: a.variantOf ?? null,
          variants: a.variants || [],
          usageCount: a.usageCount || 0,
          source: a.source || 'import',
          created: a.created || Date.now(),
          modified: a.modified || Date.now()
        });
      }

      this.store.update(s => {
        s.meta = project.meta || s.meta;

        if (project.pages && Array.isArray(project.pages)) {
          s.pages = project.pages;
          s.currentPageId = project.currentPageId
            || (project.pages[0] ? project.pages[0].id : null);
          delete s.page;
        } else if (project.page) {
          const oldPage = project.page;
          if (!oldPage.id) oldPage.id = crypto.randomUUID();
          if (!oldPage.name) oldPage.name = 'Page 1';
          if (oldPage.order === undefined) oldPage.order = 0;
          s.pages = [oldPage];
          s.currentPageId = oldPage.id;
          delete s.page;
        }

        s.ui = project.ui || s.ui;
        s.assets = assets;
      });

      this._dirty = true;
      await this.save();

      console.log('[persistence] projet importé,', assets.length, 'asset(s)');
      return true;
    } catch (err) {
      console.error('[persistence] erreur à l\'import :', err);
      alert('Erreur à la lecture du fichier : ' + err.message);
      return false;
    }
  },

  // ----------------------------------------------------------
  // Boutons export/import
  // ----------------------------------------------------------
  _wireUI() {
    const btnExport = document.getElementById('btn-save-export');
    const btnImport = document.getElementById('btn-save-import');
    const inputFile = document.getElementById('input-project-file');

    if (btnExport) {
      btnExport.addEventListener('click', () => {
        this.exportToFile();
      });
    }

    if (inputFile) {
      inputFile.addEventListener('change', async (e) => {
        const f = e.target.files?.[0];
        inputFile.value = '';
        if (!f) return;

        if (this._pendingImportFromWelcome) {
          this._pendingImportFromWelcome = false;
          const welcome = document.getElementById('welcome-screen');
          if (welcome) welcome.classList.add('hidden');
        }
        // La confirmation a déjà été demandée par app.js si on vient du
        // bouton "Charger une histoire". Si on vient de l'écran d'accueil
        // ("Continuer une histoire"), on importe directement.
        await this.importFromFile(f);
      });
    }
  }
};

// Debug : expose l'instance Dexie et l'objet Persistence sur window,
// pour pouvoir inspecter la base IndexedDB directement depuis la
// console F12 (ex : `window.__db.saves.get(...)`). Aucun impact
// sur le fonctionnement : c'est juste un alias.
window.__db = db;
window.Persistence = Persistence;