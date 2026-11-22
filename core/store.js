import { eventBus } from './eventBus.js';

// Valeurs par défaut du trait de case
export const DEFAULT_STROKE = {
  width: 2,
  color: "#1e1e2e",
  style: "solid",   // solid | dashed | dotted | double | pencil | none
  radius: 0         // arrondi des coins, en px (rect seulement)
};

// ----------------------------------------------------------
// Crée une page vierge (planche A4)
// ----------------------------------------------------------
function createInitialPage(name = "Page 1") {
  return {
    id: crypto.randomUUID(),
    name: name,
    order: 0,
    format: "A4",
    orientation: "portrait",
    widthCm: 21,
    heightCm: 29.7,
    resolution: 200,        // px/pouce (dpi) : 150, 200 ou 300
    margins: { top: 1, right: 1, bottom: 1, left: 1 },  // en cm
    marginStrokeWidth: 1,   // en px écran
    guides: { vertical: [], horizontal: [] },   // ← NOUVEAU
    cases: [],
    texts: []
  };
}

function createInitialState() {
  const firstPage = createInitialPage("Page 1");
  const initialBoxes = [
    {
      id: crypto.randomUUID(),
      name: "Créées pour l'histoire",
      type: 'auto',
      system: true
    },
    {
      id: crypto.randomUUID(),
      name: "Boîte 1",
      type: 'custom',
      system: false
    },
    {
      id: crypto.randomUUID(),
      name: "Boîte 2",
      type: 'custom',
      system: false
    }
  ];
  return {
    version: "1.0",
    meta: { title: "Nouveau projet", author: "", created: Date.now(), modified: Date.now() },
    pages: [firstPage],
    currentPageId: firstPage.id,
    assets: [],
    boxes: initialBoxes,
    ui: {
      activeSpace: "planche",
      activeCaseId: null,
      activeAssetId: null
    }
  };
}

class Store {
  constructor() {
    this.state = createInitialState();
    this.listeners = new Set();
  }

  getState() { return this.state; }

  get(selector) { return selector(this.state); }

  update(mutator, opts = {}) {
    mutator(this.state);
    this._migrateIfNeeded();
    this.state.meta.modified = Date.now();
    if (opts.silent) {
      // Mode silencieux : on ne re-rend PAS les modules.
      // On émet juste un événement pour que Persistence marque _dirty.
      eventBus.emit('store:silent-changed', this.state);
    } else {
      this.emit();
    }
  }

  // Migration douce : si on reçoit un ancien état (avec state.page),
  // on le convertit en state.pages + state.currentPageId.
  _migrateIfNeeded() {
    if (this.state.page && !this.state.pages) {
      const oldPage = this.state.page;
      // Donne un id, un nom et un ordre à l'ancienne page
      if (!oldPage.id) oldPage.id = crypto.randomUUID();
      if (!oldPage.name) oldPage.name = "Page 1";
      if (oldPage.order === undefined) oldPage.order = 0;

      this.state.pages = [oldPage];
      this.state.currentPageId = oldPage.id;
      delete this.state.page;
      console.log('[store] migration douce : ancien format converti en multi-pages.');
    }

    // Migration des guides : chaque page doit avoir un objet
    // { vertical: [], horizontal: [] }. Nécessaire pour les
    // projets enregistrés AVANT l'ajout de cette fonctionnalité.
    if (this.state.pages) {
      for (const p of this.state.pages) {
        if (!p.guides) {
          p.guides = { vertical: [], horizontal: [] };
        }
      }
    }

    // Migration "boxes" : remplace l'ancien système de genres par
    // des boîtes de rangement. La première boîte est spéciale
    // ("Créées pour l'histoire"), les autres sont nommées par
    // l'utilisateur.
    // Migration destructive (choix validé) : tous les assets perdent
    // leur ancien `genre` et passent en "à classer" (boxId null).
    if (!this.state.boxes) {
      this._initDefaultBoxes();
    }
  }

  // ----------------------------------------------------------
  // Initialise les 3 boîtes par défaut + nettoie les anciens genres.
  // Appelée une seule fois par projet (migration), ou à la création.
  // ----------------------------------------------------------
  _initDefaultBoxes() {
    this.state.boxes = [
      {
        id: crypto.randomUUID(),
        name: "Créées pour l'histoire",
        type: 'auto',      // reçoit automatiquement les créations
        system: true       // non renommable, non supprimable
      },
      {
        id: crypto.randomUUID(),
        name: "Boîte 1",
        type: 'custom',
        system: false
      },
      {
        id: crypto.randomUUID(),
        name: "Boîte 2",
        type: 'custom',
        system: false
      }
    ];

    // Migration A : tous les assets reviennent en "à classer".
    if (this.state.assets) {
      for (const a of this.state.assets) {
        a.boxId = null;
        delete a.genre;
      }
    }
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit() {
    this.listeners.forEach(fn => {
      try { fn(this.state); }
      catch (err) { console.error('[store] erreur dans un listener', err); }
    });
    eventBus.emit('store:changed', this.state);
  }

  // ---- Pages ----
  getCurrentPage() {
    return this.state.pages.find(p => p.id === this.state.currentPageId) || null;
  }

  getPage(pageId) {
    return this.state.pages.find(p => p.id === pageId) || null;
  }

  // ---- Cases (sur la page courante) ----
  getCase(caseId) {
    const page = this.getCurrentPage();
    if (!page) return null;
    return page.cases.find(c => c.id === caseId) || null;
  }

  // ---- Conversions cm ↔ px ----
  // Utilise la résolution de la page courante
  cmToPx(cm) {
    const page = this.getCurrentPage();
    const resolution = page ? page.resolution : 150;
    return (cm * resolution) / 2.54;
  }

  pxToCm(px) {
    const page = this.getCurrentPage();
    const resolution = page ? page.resolution : 150;
    return (px * 2.54) / resolution;
  }

  // Dimensions de la page courante en pixels (calculées depuis cm + résolution)
  getPagePx() {
    const p = this.getCurrentPage();
    if (!p) return { width: 0, height: 0 };
    return {
      width:  Math.round(this.cmToPx(p.widthCm)),
      height: Math.round(this.cmToPx(p.heightCm))
    };
  }

  getAsset(assetId) {
    return this.state.assets.find(a => a.id === assetId) || null;
  }

  getActiveCase() {
    return this.getCase(this.state.ui.activeCaseId);
  }

  getLibrary({ genre, tag } = {}) {
    return this.state.assets.filter(a => {
      if (genre && a.genre !== genre) return false;
      if (tag && !a.tags?.includes(tag)) return false;
      return true;
    });
  }

  getAssetUsage(assetId) {
    const used = [];
    // Parcourt toutes les pages, pas seulement la courante
    for (const page of this.state.pages) {
      for (const c of page.cases || []) {
        for (const l of c.layers || []) {
          for (const o of l.objects || []) {
            if (o.type === 'image' && o.assetId === assetId) {
              used.push({ pageId: page.id, caseId: c.id, objectId: o.id });
            }
          }
        }
      }
    }
    return used;
  }
  // ---- Boîtes de rangement ----
  getBox(boxId) {
    return (this.state.boxes || []).find(b => b.id === boxId) || null;
  }

  getAutoBox() {
    return (this.state.boxes || []).find(b => b.type === 'auto') || null;
  }

  getCustomBoxes() {
    return (this.state.boxes || []).filter(b => b.type === 'custom');
  }

  addBox(name = null) {
    if (!this.state.boxes) this.state.boxes = [];
    const existingNames = new Set(this.state.boxes.map(b => b.name));
    let finalName;
    if (name && name.trim()) {
      finalName = name.trim();
      let suffix = 2;
      while (existingNames.has(finalName)) {
        finalName = `${name.trim()} ${suffix}`;
        suffix++;
      }
    } else {
      let n = this.getCustomBoxes().length + 1;
      finalName = `Boîte ${n}`;
      while (existingNames.has(finalName)) {
        n++;
        finalName = `Boîte ${n}`;
      }
    }
    const box = { id: crypto.randomUUID(), name: finalName, type: 'custom', system: false };
    this.state.boxes.push(box);
    return box;
  }

  removeBox(boxId) {
    const box = this.getBox(boxId);
    if (!box || box.system) return false;
    for (const a of (this.state.assets || [])) {
      if (a.boxId === boxId) a.boxId = null;
    }
    this.state.boxes = this.state.boxes.filter(b => b.id !== boxId);
    return true;
  }

  renameBox(boxId, newName) {
    const box = this.getBox(boxId);
    if (!box || box.system) return false;
    if (!newName || !newName.trim()) return false;
    box.name = newName.trim();
    return true;
  }

  autoFileAsset(assetId) {
    const auto = this.getAutoBox();
    if (!auto) return false;
    const a = this.getAsset(assetId);
    if (!a) return false;
    a.boxId = auto.id;
    return true;
  }
}

export const store = new Store();