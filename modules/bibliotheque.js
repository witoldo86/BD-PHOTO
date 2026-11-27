
// ============================================================
// Module Bibliothèque — V3
// - Import multiple, images en attente dans un cartouche
// - Glisser-déposer pour classer (vers une catégorie)
// - Glisser-déposer pour reclasser (entre catégories)
// - Glisser-déposer vers le cartouche pour "déclasser"
// ============================================================

import PlancheModule from './planche.js';
const BibliothequeModule = {
  container: null,
  store: null,
  eventBus: null,

  gridEl: null,
  importZoneEl: null,
  fileInput: null,


  // Id de l'asset en cours de drag
  _draggedId: null,

  // Set des IDs des boîtes actuellement étendues (ouvertes).
  // Persiste entre les renders, sinon l'état se perd à chaque
  // modification du store.
  _expandedBoxIds: new Set(),

  // ----------------------------------------------------------
  // INIT
  // ----------------------------------------------------------
  init(container, store, eventBus) {
    this.container = container;
    this.store = store;
    this.eventBus = eventBus;

    this.renderLayout();
    this.attachEvents();
    this._installGlobalDnd();
  },

  // ----------------------------------------------------------
  // Layout
  // ----------------------------------------------------------
  renderLayout() {
    this.container.innerHTML = `
      <div class="biblio-root">
        <div class="biblio-toolbar">
  <button data-action="import">
    <img src="assets/icon-import-image.svg" alt="" class="biblio-toolbar-icon">
    Importer des images
  </button>
  <button data-action="webcam">
    <img src="assets/icon-take-photo.svg" alt="" class="biblio-toolbar-icon">
    Prendre une photo
  </button>
  <input type="file" id="biblio-file" accept="image/*" multiple hidden>
</div>

        <div class="biblio-import-zone" data-drop-target="pending"></div>

        <div class="biblio-grid"></div>
      </div>
    `;

    this.importZoneEl = this.container.querySelector('.biblio-import-zone');
    this.gridEl = this.container.querySelector('.biblio-grid');
    this.fileInput = this.container.querySelector('#biblio-file');
  },

  // ----------------------------------------------------------
  // Événements
  // ----------------------------------------------------------
  attachEvents() {
       this.container.querySelector('.biblio-toolbar').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-action]');
  if (!btn) return;
  if (btn.dataset.action === 'import') this.fileInput.click();
  if (btn.dataset.action === 'webcam') this.openWebcamModal();
// if (btn.dataset.action === 'free-images') this.openFreeImagesModal();
});

    this.fileInput.addEventListener('change', (e) => {
      const files = Array.from(e.target.files || []);
      if (!files.length) return;
      this.fileInput.value = '';
      this.importFiles(files);
    });

    // Zone en attente : dépôt pour déclasser
    this._attachDropTarget(this.importZoneEl, null);
    this.attachImportZoneEvents();

    // Délégations sur la grille : attachées UNE SEULE FOIS ici.
    // gridEl est un nœud DOM stable à travers les renders (seul
    // son innerHTML change), donc ses listeners persistent. Si
    // on les attachait dans attachGridEvents (appelée à chaque
    // render), ils s'empileraient : un clic déclencherait N
    // actions après N renders.
    this._attachGridDelegations();
  },

  // ----------------------------------------------------------
  // Délégations de clic sur la grille (une seule fois).
  // Ciblent des éléments recréés à chaque render (cartes,
  // boutons), donc on utilise e.target.closest() plutôt que
  // des addEventListener directs sur chaque élément.
  // ----------------------------------------------------------
  _attachGridDelegations() {
    // Suppression d'image
    this.gridEl.addEventListener('click', (e) => {
      const del = e.target.closest('.biblio-delete');
      if (!del) return;
      e.stopPropagation();
      this.deleteAsset(del.dataset.assetId);
    });

    // Import vers Planche (créer une case)
    this.gridEl.addEventListener('click', (e) => {
      const btn = e.target.closest('.biblio-import-planche');
      if (!btn) return;
      e.stopPropagation();
      e.preventDefault();
      this._importAssetToPlanche(btn.dataset.assetId);
    });

    // Envoi vers Retouche
    this.gridEl.addEventListener('click', (e) => {
      const btn = e.target.closest('.biblio-retouche-btn');
      if (!btn) return;
      e.stopPropagation();
      e.preventDefault();
      this._sendToRetouche(btn.dataset.assetId);
    });

    // Création de case + ouverture dans Case
    this.gridEl.addEventListener('click', (e) => {
      const btn = e.target.closest('.biblio-case-btn');
      if (!btn) return;
      e.stopPropagation();
      e.preventDefault();
      this._sendToComp(btn.dataset.assetId);
    });

    // Aperçu (clic sur la carte elle-même, hors boutons)
    this.gridEl.addEventListener('click', (e) => {
      if (e.target.closest('.biblio-delete')) return;
      if (e.target.closest('.biblio-import-planche')) return;
      if (e.target.closest('.biblio-retouche-btn')) return;
      if (e.target.closest('.biblio-case-btn')) return;
      const card = e.target.closest('.biblio-card');
      if (!card) return;
      const a = this.store.getAsset(card.dataset.assetId);
      if (a) this.openPreview(a);
    });
  },

  // ----------------------------------------------------------
  // Attache les événements drag & drop à une zone
  // (importZoneEl : cible "en attente" → genre = null)
  // ----------------------------------------------------------
   _attachDropTarget(el, genre) {
    // Rien ici pour l'instant : on gère tout via des listeners globaux
  },

  // ----------------------------------------------------------
  // Listener global dragover/drop (technique robuste)
  // ----------------------------------------------------------
  _installGlobalDnd() {
    // Détection de la cible sous la souris
    document.addEventListener('dragover', (e) => {
      if (!this._draggedId) return;

      const cat = e.target.closest('.biblio-category');
      const zone = e.target.closest('.biblio-import-zone');

      // Nettoie les anciennes mises en surbrillance
      document.querySelectorAll('.biblio-drop-hover').forEach(el => el.classList.remove('biblio-drop-hover'));

      if (cat) {
        cat.classList.add('biblio-drop-hover');
        e.preventDefault();
      } else if (zone) {
        zone.classList.add('biblio-drop-hover');
        e.preventDefault();
      }
    });

    document.addEventListener('drop', (e) => {
      const id = e.dataTransfer.getData('text/plain') || this._draggedId;
      this._draggedId = null;
      document.querySelectorAll('.biblio-drop-hover').forEach(el => el.classList.remove('biblio-drop-hover'));
      if (!id) return;

      const a = this.store.getAsset(id);
      if (!a) return;

      const cat = e.target.closest('.biblio-category');
      const zone = e.target.closest('.biblio-import-zone');

      if (cat) {
        e.preventDefault();
        const boxId = cat.dataset.dropBoxId;
        this.store.update(() => {
          a.boxId = boxId || null;
          a.modified = Date.now();
        });
      } else if (zone) {
        e.preventDefault();
        this.store.update(() => {
          a.boxId = null;
          a.modified = Date.now();
        });
      }
    });

    document.addEventListener('dragend', () => {
      this._draggedId = null;
      document.querySelectorAll('.biblio-drop-hover').forEach(el => el.classList.remove('biblio-drop-hover'));
    });
  },

  // ----------------------------------------------------------
  // Import
  // ----------------------------------------------------------
  async importFiles(fileList) {
    const files = Array.from(fileList).filter(f => f.type.startsWith('image/'));
    if (!files.length) return;

    const newAssets = [];
    for (const file of files) {
      const src = URL.createObjectURL(file);
      newAssets.push({
        id: crypto.randomUUID(),
        name: file.name.replace(/\.[^.]+$/, ''),
        boxId: null,
        tags: [],
        src,
        currentSrc: src,
        variantOf: null,
        variants: [],
        usageCount: 0,
        source: 'import',
        created: Date.now(),
        modified: Date.now()
      });
    }

    this.store.update(s => {
      s.assets.push(...newAssets);
    });

    this.eventBus.emit('library:import', { count: newAssets.length });
  },

  // ----------------------------------------------------------
  // Suppression
  // ----------------------------------------------------------
  deleteAsset(assetId) {
    const a = this.store.getAsset(assetId);
    if (!a) return;

    if (a.src && a.src.startsWith('blob:')) URL.revokeObjectURL(a.src);
    if (a.currentSrc && a.currentSrc !== a.src && a.currentSrc.startsWith('blob:')) {
      URL.revokeObjectURL(a.currentSrc);
    }

    this.store.update(s => {
      s.assets = s.assets.filter(x => x.id !== assetId);
    });
  },

  // ----------------------------------------------------------
  // Changement de genre (menu déroulant — conservé au cas où)
  // ----------------------------------------------------------
  setGenre(assetId, genre) {
    const a = this.store.getAsset(assetId);
    if (!a) return;
    this.store.update(() => {
      a.genre = genre;
      a.modified = Date.now();
    });
  },

  // ----------------------------------------------------------
  // Importe un asset comme nouvelle case dans Planche, sur la
  // page courante, SANS changer d'onglet.
  // ----------------------------------------------------------
  async _importAssetToPlanche(assetId) {
    const asset = this.store.getAsset(assetId);
    if (!asset) return;

    // Vérifie si on vient d'un clic sur "Image" dans une case
    // de Planche, avec un Album vide (contexte mémorisé).
    const pendingCaseId = PlancheModule._pendingImageTargetCaseId;
    
    if (pendingCaseId) {
      // Efface la mémoire pour ne pas affecter les prochains imports
      PlancheModule._pendingImageTargetCaseId = null;
      
      // Insère l'image DANS la case mémorisée
      PlancheModule._insertImageInSelectedCase(assetId, pendingCaseId);
      PlancheModule.showToast(`Image ajoutée à la case`, 2000);
      
      // Bascule sur Planche pour que l'utilisateur voit le résultat
      const plancheTab = document.querySelector('.tab-btn[data-space="planche"]');
      if (plancheTab) plancheTab.click();
      
      // Réinitialise la modale d'aperçu si elle était ouverte
      this.closePreview();
      return;
    }

    // Comportement normal : création d'une nouvelle case
    if (typeof PlancheModule._createCaseFromImage === 'function') {
      await PlancheModule._createCaseFromImage(assetId);
      PlancheModule.showToast('Image importée dans la page', 2000);

      requestAnimationFrame(() => {
        this._showPlanchePreview(asset);
      });
    } else {
      console.warn('[biblio] PlancheModule._createCaseFromImage introuvable');
    }
  },

  // ----------------------------------------------------------
  // Envoie un asset vers l'onglet Retouche.
  // Le bus d'événements fait le reste :
  //   - app.js bascule sur l'onglet Retouche
  //   - retouche.js charge l'asset (loadAssetById)
  // ----------------------------------------------------------
  _sendToRetouche(assetId) {
    const asset = this.store.getAsset(assetId);
    if (!asset) return;
    this.eventBus.emit('retouche:open-request', {
      assetId,
      guide: null,
      source: 'Bibliothèque'
    });
  },

  // ----------------------------------------------------------
  // Crée une case dans Planche à partir d'un asset, puis
  // bascule sur l'onglet Comp avec cette case ouverte.
  // ----------------------------------------------------------
  _sendToComp(assetId) {
    const asset = this.store.getAsset(assetId);
    if (!asset) return;

    // Cas spécial : on vient de Comp (Album vide).
    const pendingCaseId = window.__pendingCompImageTargetCaseId;
    if (pendingCaseId) {
      window.__pendingCompImageTargetCaseId = null; // consommé
      
      // 1. On s'abonne au changement d'espace AVANT de cliquer sur l'onglet,
      //    pour être sûr de ne pas rater l'événement.
      const off = this.eventBus.on('space:changed', ({ space }) => {
        if (space === 'comp') {
          off();
          // 2. On attend le prochain frame pour que Comp ait fini son render initial
          requestAnimationFrame(() => {
            // 3. On demande à Comp d'insérer l'image
            this.eventBus.emit('comp:insert-image-request', { caseId: pendingCaseId, assetId });
          });
        }
      });

      // 4. Bascule sur l'onglet Comp
      const compTab = document.querySelector('.tab-btn[data-space="comp"]');
      if (compTab) {
        compTab.disabled = false;
        compTab.click();
      }
      
      this.closePreview();
      return;
    }

    // Comportement normal (création d'une nouvelle case dans Planche)
    if (typeof PlancheModule._createCaseFromImage !== 'function') {
      console.warn('[biblio] PlancheModule._createCaseFromImage introuvable');
      return;
    }

    PlancheModule._createCaseFromImage(assetId);
    const caseId = PlancheModule.selectedCaseId;
    if (!caseId) return;

    this.eventBus.emit('comp:open-request', { caseId });
  },
  
    // ----------------------------------------------------------
  // Aperçu "volet" de la planche, après un import.
  // Ouvre un panneau depuis la gauche qui montre le rendu
  // de la page courante. Fermeture par clic sur le volet, sur
  // le fond, ou Échap.
  // ----------------------------------------------------------
  _showPlanchePreview(asset) {
    // Ferme un éventuel aperçu déjà ouvert (pour le rafraîchir)
    this.closePlanchePreview();

    // Récupère le SVG propre de la page courante (même rendu
    // que pour l'export PDF : pas de poignées, pas de cadres).
    const page = this.store.getCurrentPage();
    if (!page) return;

    let preview;
    try {
      preview = PlancheModule._buildCleanSvgForPage(page);
    } catch (e) {
      console.warn('[biblio] impossible de générer l\'aperçu de planche', e);
      return;
    }
    if (!preview) return;

    const backdrop = document.createElement('div');
    backdrop.className = 'biblio-preview-backdrop';
    backdrop.innerHTML = `
      <div class="biblio-preview-volet">
        <div class="biblio-preview-header">
          <h3>Ajouté à la planche</h3>
          <button class="biblio-preview-close" title="Fermer (Échap)">✕</button>
        </div>
        <div class="biblio-preview-body"></div>
        <div class="biblio-preview-footer">
          <span class="biblio-preview-info">« ${this._escapeHtml(asset.name || 'Image')} » a été ajoutée à la page en cours.</span>
          <button class="biblio-preview-goto">Aller sur Planche</button>
        </div>
      </div>
    `;

    // Injecte le SVG (remplit le body)
    const body = backdrop.querySelector('.biblio-preview-body');
    preview.svg.style.width = '100%';
    preview.svg.style.height = 'auto';
    preview.svg.style.maxHeight = '100%';
    preview.svg.style.display = 'block';
    preview.svg.style.boxShadow = '0 4px 16px rgba(0,0,0,0.4)';
    body.appendChild(preview.svg);

    // Fermetures
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) this.closePlanchePreview();
    });
    backdrop.querySelector('.biblio-preview-close').addEventListener('click', () => {
      this.closePlanchePreview();
    });

    // Bouton "Aller sur Planche"
    backdrop.querySelector('.biblio-preview-goto').addEventListener('click', () => {
      this.closePlanchePreview();
      const plancheTab = document.querySelector('.tab-btn[data-space="planche"]');
      if (plancheTab) plancheTab.click();
    });

    this._previewEscHandler = (e) => {
      if (e.key === 'Escape') this.closePlanchePreview();
    };
    window.addEventListener('keydown', this._previewEscHandler);

    document.body.appendChild(backdrop);
    this._planchePreviewBackdrop = backdrop;

    // Déclenche l'animation d'ouverture (le CSS fait le travail)
    requestAnimationFrame(() => {
      backdrop.classList.add('open');
    });
  },

  closePlanchePreview() {
    if (this._previewEscHandler) {
      window.removeEventListener('keydown', this._previewEscHandler);
      this._previewEscHandler = null;
    }
    if (this._planchePreviewBackdrop) {
      const b = this._planchePreviewBackdrop;
      b.classList.remove('open');
      setTimeout(() => b.remove(), 300);
      this._planchePreviewBackdrop = null;
    }
  },

  // ----------------------------------------------------------
  // RENDU
  // ----------------------------------------------------------
  render(state) {
    if (!this.gridEl) return;

    // Clignotement du bouton d'import si l'Album est vide.
    // Attire l'œil vers l'action principale quand il n'y a rien
    // d'autre à faire. Dès qu'une première image est importée,
    // state.assets.length > 0 et l'animation s'arrête.
    const importBtn = this.container.querySelector('.biblio-toolbar button[data-action="import"]');
    if (importBtn) {
      importBtn.classList.toggle('biblio-blink', (state.assets || []).length === 0);
    }

    const boxes = state.boxes || [];
    const autoBox = boxes.find(b => b.type === 'auto');
    const customBoxes = boxes.filter(b => b.type === 'custom');
    const pending = state.assets.filter(a => !a.boxId);

    // --- Zone en attente ---
    if (!pending.length) {
      this.importZoneEl.innerHTML = '';
      this.importZoneEl.style.display = 'none';
    } else {
      this.importZoneEl.style.display = '';
      this.importZoneEl.innerHTML = `
        <div class="biblio-import-card">
          <div class="biblio-import-header">
            Images à classer (${pending.length}) — glissez-les dans une boîte pour les ranger
          </div>
          <div class="biblio-pending-list">
            ${pending.map(a => this._renderPendingItem(a)).join('')}
          </div>
        </div>
      `;
    }

    // --- Construction des boîtes ---
    let html = '';

    const renderBox = (box, isSystem) => {
      const items = state.assets.filter(a => a.boxId === box.id);
      const nameEsc = this._escapeHtml(box.name);
      const titleClass = isSystem ? 'biblio-genre biblio-genre-system' : 'biblio-genre biblio-genre-editable';
      const titleAttr = isSystem ? '' : 'title="Double-cliquez pour renommer"';
      const deleteBtn = isSystem
        ? ''
        : `<button class="biblio-box-delete" data-box-id="${box.id}" title="Supprimer cette boîte">✕</button>`;

      // État étendu (persisté dans _expandedBoxIds).
      const isExpanded = this._expandedBoxIds.has(box.id);
      const expandBtn = `<button class="biblio-box-expand" data-box-id="${box.id}" title="${isExpanded ? 'Réduire' : 'Étendre'}">${isExpanded ? '▼' : '▶'}</button>`;

      // LIMITE D'AFFICHAGE : en mode fermé, on n'affiche que les 6
      // premières cartes dans le DOM. En mode étendu, on affiche tout.
      // (Le CSS overflow: hidden ne fonctionne pas de manière fiable
      //  sur une grille imbriquée dans un flex. Limiter en JS est
      //  plus robuste.)
      const PREVIEW_LIMIT = 3;
      const itemsToShow = isExpanded ? items : items.slice(0, PREVIEW_LIMIT);
      const hiddenCount = items.length - itemsToShow.length;

      let body = '';
      if (itemsToShow.length) {
        body = `<div class="biblio-group">${itemsToShow.map(a => this._renderCard(a)).join('')}</div>`;
        if (hiddenCount > 0) {
          body += `<button class="biblio-show-more" data-box-id="${box.id}">▾ Afficher les ${hiddenCount} autres image${hiddenCount > 1 ? 's' : ''}</button>`;
        }
      } else {
        body = `<p class="biblio-cat-empty">${isSystem
          ? "Les images créées dans Comp ou Retouche arriveront ici automatiquement."
          : "Déposez une image ici."
        }</p>`;
      }

      const expandClass = isExpanded ? ' expanded' : '';
      return `
        <div class="biblio-category${isSystem ? ' biblio-category-system' : ''}${expandClass}" data-drop-box-id="${box.id}">
          <div class="biblio-category-header">
            <h3 class="${titleClass}" data-box-id="${box.id}" ${titleAttr}>${nameEsc}</h3>
            <span class="biblio-count">(${items.length})</span>
            ${deleteBtn}
            ${expandBtn}
          </div>
          ${body}
        </div>
      `;
    };

    // Boîtes custom d'abord
    for (const box of customBoxes) {
      html += renderBox(box, false);
    }

    // Bouton "+ Nouvelle boîte" : à côté des boîtes custom, donc
    // AVANT la boîte système (qui prend toute la largeur en bas).
    html += `
      <button class="biblio-add-box-btn" data-action="add-box">＋ Nouvelle boîte</button>
    `;

    // Boîte système en dernier (elle prend toute la largeur)
    if (autoBox) html += renderBox(autoBox, true);

    this.gridEl.innerHTML = html;
    this.attachGridEvents();
  },

  // ----------------------------------------------------------
  // Fragment HTML : carte d'une image classée
  // ----------------------------------------------------------
  _renderCard(a) {
    return `
      <div class="biblio-card" draggable="true" data-asset-id="${a.id}">
        <div class="biblio-thumb">
          <img src="${a.currentSrc}" alt="${a.name}" draggable="false">
        </div>
        <div class="biblio-meta">
          <span class="biblio-name" title="${a.name}">${a.name}</span>
        </div>
        <button class="biblio-delete" data-asset-id="${a.id}" title="Supprimer">✕</button>
        <button class="biblio-import-planche" data-asset-id="${a.id}" title="Importer dans Planche comme case">
          <img src="assets/icon-planche.svg" alt="" draggable="false">
        </button>
        <button class="biblio-retouche-btn" data-asset-id="${a.id}" title="Ouvrir dans Retouche">
          <img src="assets/icon-retouche.svg" alt="" draggable="false">
        </button>
        <button class="biblio-case-btn" data-asset-id="${a.id}" title="Créer une case et ouvrir dans Case">
          <img src="assets/icon-case.svg" alt="" draggable="false">
        </button>
      </div>
    `;
  },

  // ----------------------------------------------------------
  // Fragment HTML : vignette d'une image en attente
  // ----------------------------------------------------------
   _renderPendingItem(a) {
    return `
      <div class="biblio-pending-item" draggable="true" data-asset-id="${a.id}">
        <img src="${a.currentSrc}" alt="${a.name}" draggable="false">
        <button class="biblio-import-planche" data-asset-id="${a.id}" title="Importer dans Planche comme case">
          <img src="assets/icon-planche.svg" alt="" draggable="false">
        </button>
        <button class="biblio-retouche-btn" data-asset-id="${a.id}" title="Ouvrir dans Retouche">
          <img src="assets/icon-retouche.svg" alt="" draggable="false">
        </button>
        <button class="biblio-case-btn" data-asset-id="${a.id}" title="Créer une case et ouvrir dans Case">
          <img src="assets/icon-case.svg" alt="" draggable="false">
        </button>
        <button class="biblio-delete" data-asset-id="${a.id}" title="Supprimer">✕</button>
      </div>
    `;
  },

  // ----------------------------------------------------------
  // Événements délégués
  // ----------------------------------------------------------
  attachGridEvents() {
    // Attache le drop sur chaque catégorie
    this.gridEl.querySelectorAll('.biblio-category').forEach(cat => {
      this._attachDropTarget(cat, cat.dataset.dropBoxId);
    });
    // --- Bouton "Nouvelle boîte" ---
    this.gridEl.querySelectorAll('.biblio-add-box-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const box = this.store.addBox();
        this.store.update(() => {});
      });
    });

    // --- Édition in-place du nom (double-clic) ---
    this.gridEl.querySelectorAll('.biblio-genre-editable').forEach(titleEl => {
      titleEl.addEventListener('dblclick', (e) => {
        e.stopPropagation();
        this._startRenameBox(titleEl.dataset.boxId, titleEl);
      });
    });
    // --- Bouton Étendre / Réduire les boîtes ---
    this.gridEl.querySelectorAll('.biblio-box-expand').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const cat = btn.closest('.biblio-category');
        if (!cat) return;
        const boxId = btn.dataset.boxId;
        const wasExpanded = this._expandedBoxIds.has(boxId);
        if (wasExpanded) {
          this._expandedBoxIds.delete(boxId);
        } else {
          this._expandedBoxIds.add(boxId);
        }
        // Met à jour immédiatement le DOM sans re-render complet.
        cat.classList.toggle('expanded', !wasExpanded);
        btn.textContent = !wasExpanded ? '▼' : '▶';
        btn.title = !wasExpanded ? 'Réduire' : 'Étendre';
        // Re-render pour afficher ou masquer les cartes au-delà de la limite
        this.render(this.store.getState());
      });
    });

    // --- Bouton "Afficher les N autres" (dans les boîtes fermées) ---
    this.gridEl.querySelectorAll('.biblio-show-more').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const boxId = btn.dataset.boxId;
        this._expandedBoxIds.add(boxId);
        this.render(this.store.getState());
      });
    });

    // --- Suppression de boîte ---
    this.gridEl.querySelectorAll('.biblio-box-delete').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const boxId = btn.dataset.boxId;
        const box = this.store.getBox(boxId);
        if (!box) return;
        const count = this.store.getState().assets.filter(a => a.boxId === boxId).length;
        const msg = count > 0
          ? `Supprimer la boîte « ${box.name} » ?\nLes ${count} image(s) qu'elle contient retourneront dans « À classer ».`
          : `Supprimer la boîte « ${box.name} » ?`;
        if (!confirm(msg)) return;
        this.store.removeBox(boxId);
        this.store.update(() => {});
      });
    });

    // (Les délégations de clic sur la grille sont maintenant
    //  attachées une seule fois dans _attachGridDelegations,
    //  appelée par attachEvents. Voir plus haut.)

    // Délégation : drag start sur les cartes
    this.gridEl.querySelectorAll('.biblio-card').forEach(card => {
      card.addEventListener('dragstart', (e) => {
        this._draggedId = card.dataset.assetId;
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', this._draggedId);
        card.classList.add('biblio-dragging');
        // Cache la "ghost image" native du navigateur. On utilise
        // un <div> de 1×1 pixel avec opacity: 0. Contrairement à
        // une Image (qui peut ne pas être chargée au moment de
        // setDragImage), un div est toujours prêt → aucune icône
        // de fichier par défaut.
        const blank = document.createElement('div');
        blank.style.cssText = 'position:fixed;top:-1000px;left:-1000px;width:1px;height:1px;opacity:0;pointer-events:none;';
        document.body.appendChild(blank);
        e.dataTransfer.setDragImage(blank, 0, 0);
        setTimeout(() => blank.remove(), 0);
      });
      card.addEventListener('dragend', () => {
        this._draggedId = null;
        card.classList.remove('biblio-dragging');
      });
    });
  },

  // ----------------------------------------------------------
  // Renommage in-place d'une boîte (double-clic sur son nom)
  // ----------------------------------------------------------
  _startRenameBox(boxId, titleEl) {
    const box = this.store.getBox(boxId);
    if (!box || box.system) return;

    const originalText = box.name;
    const input = document.createElement('input');
    input.type = 'text';
    input.value = originalText;
    input.className = 'biblio-box-rename-input';
    titleEl.replaceWith(input);
    input.focus();
    input.select();

    const commit = () => {
      const newName = input.value.trim();
      if (newName && newName !== originalText) {
        this.store.renameBox(boxId, newName);
      }
      this.store.update(() => {});
    };

    const cancel = () => {
      this.store.update(() => {});
    };

    input.addEventListener('blur', commit);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        input.blur();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        input.removeEventListener('blur', commit);
        cancel();
      }
    });
  },

  // ----------------------------------------------------------
  // Petite fonction d'échappement HTML (pour les noms de boîtes)
  // ----------------------------------------------------------
  _escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = String(str);
    return div.innerHTML;
  },


  // ----------------------------------------------------------
  // Événements de la zone en attente
  // ----------------------------------------------------------
  attachImportZoneEvents() {
    // Délégation : suppression sur les vignettes en attente
    this.importZoneEl.addEventListener('click', (e) => {
      const del = e.target.closest('.biblio-delete');
      if (!del) return;
      e.stopPropagation();
      this.deleteAsset(del.dataset.assetId);
    });
        // Délégation : import vers Planche (vignettes en attente)
    this.importZoneEl.addEventListener('click', (e) => {
      const btn = e.target.closest('.biblio-import-planche');
      if (!btn) return;
      e.stopPropagation();
      e.preventDefault();
      this._importAssetToPlanche(btn.dataset.assetId);
    });

    // Délégation : envoi vers Retouche (vignettes en attente)
    this.importZoneEl.addEventListener('click', (e) => {
      const btn = e.target.closest('.biblio-retouche-btn');
      if (!btn) return;
      e.stopPropagation();
      e.preventDefault();
      this._sendToRetouche(btn.dataset.assetId);
    });

    // Délégation : création de case + ouverture dans Case (vignettes)
    this.importZoneEl.addEventListener('click', (e) => {
      const btn = e.target.closest('.biblio-case-btn');
      if (!btn) return;
      e.stopPropagation();
      e.preventDefault();
      this._sendToComp(btn.dataset.assetId);
    });

    // Délégation : aperçu
    this.importZoneEl.addEventListener('click', (e) => {
      if (e.target.closest('.biblio-delete')) return;
      if (e.target.closest('.biblio-import-planche')) return;
      if (e.target.closest('.biblio-retouche-btn')) return;
      if (e.target.closest('.biblio-case-btn')) return;
      const item = e.target.closest('.biblio-pending-item');
      if (!item) return;
      const a = this.store.getAsset(item.dataset.assetId);
      if (a) this.openPreview(a);
    });

    // Délégation : dragstart sur les vignettes en attente
    this.importZoneEl.addEventListener('dragstart', (e) => {
      const item = e.target.closest('.biblio-pending-item');
      if (!item) return;
      this._draggedId = item.dataset.assetId;
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', this._draggedId);
      item.classList.add('biblio-dragging');
      // Même technique que pour les cartes : <div> invisible.
      const blank = document.createElement('div');
      blank.style.cssText = 'position:fixed;top:-1000px;left:-1000px;width:1px;height:1px;opacity:0;pointer-events:none;';
      document.body.appendChild(blank);
      e.dataTransfer.setDragImage(blank, 0, 0);
      setTimeout(() => blank.remove(), 0);
    });

    // Délégation : dragend
    this.importZoneEl.addEventListener('dragend', (e) => {
      const item = e.target.closest('.biblio-pending-item');
      if (item) item.classList.remove('biblio-dragging');
      this._draggedId = null;
    });
  },
   // ----------------------------------------------------------
  // Photomaton — ouverture de la modal + activation caméra
  // ----------------------------------------------------------
  async openWebcamModal() {
    this.closeWebcamModal();

    const backdrop = document.createElement('div');
    backdrop.className = 'biblio-webcam-backdrop';
    backdrop.innerHTML = `
      <div class="biblio-webcam-modal">
        <div class="biblio-webcam-header">
          <h3>Prendre une photo</h3>
          <button class="biblio-webcam-close" title="Fermer">✕</button>
        </div>
        <div class="biblio-webcam-body">
          <div class="biblio-webcam-preview">
            <video class="biblio-webcam-video" autoplay playsinline muted></video>
            <div class="biblio-webcam-countdown" hidden>3</div>
          </div>
          <div class="biblio-webcam-controls">
            <label class="biblio-webcam-checkbox">
              <input type="checkbox" class="biblio-webcam-mirror" checked>
              Effet miroir
            </label>
            <label class="biblio-webcam-checkbox">
              <input type="checkbox" class="biblio-webcam-countdown-toggle" checked>
              Compte à rebours (3 s)
            </label>
          </div>
          <p class="biblio-webcam-error" hidden></p>
        </div>
        <div class="biblio-webcam-footer">
          <button class="biblio-webcam-capture">📷 Prendre la photo</button>
        </div>
      </div>
    `;

    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) this.closeWebcamModal();
    });

    backdrop.querySelector('.biblio-webcam-close').addEventListener('click', () => {
      this.closeWebcamModal();
    });

    this._webcamEscHandler = (e) => {
      if (e.key === 'Escape') this.closeWebcamModal();
    };
    window.addEventListener('keydown', this._webcamEscHandler);

    document.body.appendChild(backdrop);
    this._webcamBackdrop = backdrop;

    const video = backdrop.querySelector('.biblio-webcam-video');
    const mirror = backdrop.querySelector('.biblio-webcam-mirror');
    const captureBtn = backdrop.querySelector('.biblio-webcam-capture');
    const errorEl = backdrop.querySelector('.biblio-webcam-error');
    const countdownToggle = backdrop.querySelector('.biblio-webcam-countdown-toggle');

    // Effet miroir initial
    if (mirror.checked) video.classList.add('mirror');
    mirror.addEventListener('change', () => {
      video.classList.toggle('mirror', mirror.checked);
    });

    // Activation caméra
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false
      });
      this._webcamStream = stream;
      video.srcObject = stream;
    } catch (err) {
      errorEl.hidden = false;
      errorEl.textContent = "Impossible d'accéder à la caméra. " +
        "Vérifiez que la caméra est branchée et que vous avez autorisé l'accès. " +
        "(Détail : " + err.message + ")";
      captureBtn.disabled = true;
      captureBtn.style.opacity = '0.5';
      captureBtn.style.cursor = 'not-allowed';
      return;
    }

    // Bouton "Prendre la photo" : compte à rebours OU capture directe
    captureBtn.addEventListener('click', () => {
      if (countdownToggle && countdownToggle.checked) {
        this._startWebcamCountdown();
      } else {
        this._captureWebcamFrame();
      }
    });
  },
    // ----------------------------------------------------------
  // Fermeture de la modal + libération caméra
  // ----------------------------------------------------------
  closeWebcamModal() {
    if (this._webcamEscHandler) {
      window.removeEventListener('keydown', this._webcamEscHandler);
      this._webcamEscHandler = null;
    }
    if (this._webcamCountdownTimer) {
      clearInterval(this._webcamCountdownTimer);
      this._webcamCountdownTimer = null;
    }
    if (this._webcamStream) {
      this._webcamStream.getTracks().forEach(t => t.stop());
      this._webcamStream = null;
    }
    if (this._webcamBackdrop) {
      this._webcamBackdrop.remove();
      this._webcamBackdrop = null;
    }
  },

  // ----------------------------------------------------------
  // Compte à rebours avant capture
  // ----------------------------------------------------------
  _startWebcamCountdown() {
    if (!this._webcamBackdrop) return;

    const countdownEl = this._webcamBackdrop.querySelector('.biblio-webcam-countdown');
    const captureBtn = this._webcamBackdrop.querySelector('.biblio-webcam-capture');

    if (!countdownEl || !captureBtn) return;

    let n = 3;
    countdownEl.textContent = n;
    countdownEl.hidden = false;
    captureBtn.disabled = true;

    this._webcamCountdownTimer = setInterval(() => {
      n--;
      if (n > 0) {
        countdownEl.textContent = n;
      } else {
        clearInterval(this._webcamCountdownTimer);
        this._webcamCountdownTimer = null;
        countdownEl.hidden = true;
        this._captureWebcamFrame();
      }
    }, 1000);
  },

  // ----------------------------------------------------------
  // Capture d'une frame depuis le flux vidéo
  // ----------------------------------------------------------
  _captureWebcamFrame() {
    if (!this._webcamBackdrop) return;

    const video = this._webcamBackdrop.querySelector('.biblio-webcam-video');
    const mirror = this._webcamBackdrop.querySelector('.biblio-webcam-mirror');
    if (!video) return;

    const w = video.videoWidth || 1280;
    const h = video.videoHeight || 720;

    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');

    // Si l'effet miroir est activé, on inverse l'image
    // horizontalement à la capture (car le CSS ne s'applique
    // qu'à l'affichage, pas aux pixels du canvas).
    if (mirror && mirror.checked) {
      ctx.translate(w, 0);
      ctx.scale(-1, 1);
    }
    ctx.drawImage(video, 0, 0, w, h);

    canvas.toBlob((blob) => {
      if (!blob) return;
      this._showWebcamResult(blob);
    }, 'image/png');
  },

  // ----------------------------------------------------------
  // Aperçu du résultat avec boutons Reprendre / Utiliser
  // ----------------------------------------------------------
  _showWebcamResult(blob) {
    if (!this._webcamBackdrop) return;

    const body = this._webcamBackdrop.querySelector('.biblio-webcam-body');
    const footer = this._webcamBackdrop.querySelector('.biblio-webcam-footer');
    if (!body || !footer) return;

    const url = URL.createObjectURL(blob);

    body.innerHTML = `
      <div class="biblio-webcam-preview">
        <img class="biblio-webcam-result" src="${url}" alt="Photo capturée">
      </div>
    `;

    footer.innerHTML = `
      <button class="biblio-webcam-retake">↺ Reprendre</button>
      <button class="biblio-webcam-use">✓ Ajouter à la Bibliothèque</button>
    `;

    footer.querySelector('.biblio-webcam-retake').addEventListener('click', () => {
      URL.revokeObjectURL(url);
      this.closeWebcamModal();
      this.openWebcamModal();
    });

    footer.querySelector('.biblio-webcam-use').addEventListener('click', () => {
      this._addWebcamAsset(blob);
      this.closeWebcamModal();
    });
  },

  // ----------------------------------------------------------
  // Ajoute la photo capturée comme nouvel asset (en attente)
  // ----------------------------------------------------------
  _addWebcamAsset(blob) {
    const src = URL.createObjectURL(blob);
    const now = new Date();
    const stamp = now.getFullYear() + '-' +
      String(now.getMonth() + 1).padStart(2, '0') + '-' +
      String(now.getDate()).padStart(2, '0') + '_' +
      String(now.getHours()).padStart(2, '0') + 'h' +
      String(now.getMinutes()).padStart(2, '0') + 'm' +
      String(now.getSeconds()).padStart(2, '0');

    const asset = {
      id: crypto.randomUUID(),
      name: 'photo_' + stamp,
      boxId: null,
      tags: [],
      src,
      currentSrc: src,
      variantOf: null,
      variants: [],
      usageCount: 0,
      source: 'webcam',
      created: Date.now(),
      modified: Date.now()
    };

    this.store.update(s => {
      s.assets.push(asset);
    });

    this.eventBus.emit('library:import', { count: 1 });
  },

  // ----------------------------------------------------------
  // Aperçu (modal)
  // ----------------------------------------------------------
  openPreview(asset) {
    this.closePreview();

    const backdrop = document.createElement('div');
    backdrop.className = 'biblio-modal-backdrop';
    backdrop.innerHTML = `
      <div class="biblio-modal">
        <button class="biblio-modal-close" title="Fermer">✕</button>
        <div class="biblio-modal-actions">
          <button class="biblio-import-planche" data-asset-id="${asset.id}" title="Importer dans Planche comme case">
            <img src="assets/icon-planche.svg" alt="" draggable="false">
          </button>
          <button class="biblio-retouche-btn" data-asset-id="${asset.id}" title="Ouvrir dans Retouche">
            <img src="assets/icon-retouche.svg" alt="" draggable="false">
          </button>
          <button class="biblio-case-btn" data-asset-id="${asset.id}" title="Créer une case et ouvrir dans Case">
            <img src="assets/icon-case.svg" alt="" draggable="false">
          </button>
        </div>
        <img src="${asset.currentSrc}" alt="${asset.name}">
        <div class="biblio-modal-name-row">
          <span class="biblio-modal-name" data-asset-id="${asset.id}">${asset.name}</span>
          <button class="biblio-modal-rename" title="Renommer" data-asset-id="${asset.id}">✎</button>
        </div>
      </div>
    `;

    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) this.closePreview();
    });

    backdrop.querySelector('.biblio-modal-close').addEventListener('click', () => {
      this.closePreview();
    });
    
       // Bouton Renommer
    backdrop.querySelector('.biblio-modal-rename').addEventListener('click', (e) => {
      e.stopPropagation();
      this._startRenameInPreview(asset.id, backdrop);
    }); 

    document.body.appendChild(backdrop);

    // Boutons d'action dans l'aperçu agrandi
    const importBtn = backdrop.querySelector('.biblio-modal-actions .biblio-import-planche');
    if (importBtn) {
      importBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.closePreview();
        this._importAssetToPlanche(asset.id);
      });
    }
    const retoucheBtn = backdrop.querySelector('.biblio-modal-actions .biblio-retouche-btn');
    if (retoucheBtn) {
      retoucheBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.closePreview();
        this._sendToRetouche(asset.id);
      });
    }
    const caseBtn = backdrop.querySelector('.biblio-modal-actions .biblio-case-btn');
    if (caseBtn) {
      caseBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.closePreview();
        this._sendToComp(asset.id);
      });
    }

    this._escHandler = (e) => {
      if (e.key === 'Escape') this.closePreview();
    };
    window.addEventListener('keydown', this._escHandler);
  },
  // ----------------------------------------------------------
  // Passe en mode édition pour renommer un asset
  // depuis la modal d'aperçu
  // ----------------------------------------------------------
  _startRenameInPreview(assetId, backdrop) {
    const nameEl = backdrop.querySelector('.biblio-modal-name');
    const renameBtn = backdrop.querySelector('.biblio-modal-rename');
    if (!nameEl || !renameBtn) return;

    const asset = this.store.getAsset(assetId);
    if (!asset) return;

    // Remplace le <span> par un <input>
    const input = document.createElement('input');
    input.type = 'text';
    input.value = asset.name;
    input.className = 'biblio-modal-rename-input';
    nameEl.replaceWith(input);
    renameBtn.style.display = 'none';

    input.focus();
    input.select();

    const commit = () => {
      const newName = input.value.trim() || asset.name;
      this.store.update(s => {
        const a = s.assets.find(x => x.id === assetId);
        if (a) {
          a.name = newName;
          a.modified = Date.now();
        }
      });
      // Rétablit le span avec le nouveau nom
      const newSpan = document.createElement('span');
      newSpan.className = 'biblio-modal-name';
      newSpan.dataset.assetId = assetId;
      newSpan.textContent = newName;
      input.replaceWith(newSpan);
      renameBtn.style.display = '';
    };

    const cancel = () => {
      const newSpan = document.createElement('span');
      newSpan.className = 'biblio-modal-name';
      newSpan.dataset.assetId = assetId;
      newSpan.textContent = asset.name;
      input.replaceWith(newSpan);
      renameBtn.style.display = '';
    };

    input.addEventListener('blur', commit);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        input.blur();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        cancel();
      }
    });
  },
  closePreview() {
    document.querySelectorAll('.biblio-modal-backdrop').forEach(el => el.remove());
    if (this._escHandler) {
      window.removeEventListener('keydown', this._escHandler);
      this._escHandler = null;
    }
  },
  // ----------------------------------------------------------
  // Ouvre la modale de recherche d'images libres de droit (Openverse)
  // ----------------------------------------------------------
  openFreeImagesModal() {
    // Ferme une éventuelle modale déjà ouverte
    document.querySelectorAll('.biblio-free-images-backdrop').forEach(el => el.remove());

    const backdrop = document.createElement('div');
    backdrop.className = 'biblio-free-images-backdrop';
    backdrop.innerHTML = `
      <div class="biblio-free-images-modal">
        <div class="biblio-free-images-header">
          <h3>Rechercher des images libres de droit</h3>
          <button class="biblio-free-images-close" title="Fermer">✕</button>
        </div>
        <div class="biblio-free-images-search">
          <input type="text" id="free-images-query" placeholder="Rechercher (ex: lion, paysage...)" />
          <button id="free-images-btn">Rechercher</button>
        </div>
        <div class="biblio-free-images-results" id="free-images-results">
          <p class="biblio-free-images-hint">Saisissez un mot-clé pour commencer.</p>
        </div>
      </div>
    `;

    // Fermer la modale
    const close = () => {
      backdrop.remove();
      window.removeEventListener('keydown', this._freeImagesEscHandler);
    };
    this._freeImagesEscHandler = (e) => {
      if (e.key === 'Escape') close();
    };
    window.addEventListener('keydown', this._freeImagesEscHandler);
    backdrop.querySelector('.biblio-free-images-close').addEventListener('click', close);
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) close();
    });

    // Lancer la recherche
    const search = () => this._searchFreeImages();
    backdrop.querySelector('#free-images-btn').addEventListener('click', search);
    backdrop.querySelector('#free-images-query').addEventListener('keypress', (e) => {
      if (e.key === 'Enter') search();
    });

    document.body.appendChild(backdrop);
  },

  // ----------------------------------------------------------
  // Interroge l'API Openverse et affiche les résultats dans la modale
  // ----------------------------------------------------------
  async _searchFreeImages() {
    const queryInput = document.getElementById('free-images-query');
    const resultsEl = document.getElementById('free-images-results');
    if (!queryInput || !resultsEl) return;

    const query = queryInput.value.trim();
    if (!query) {
      resultsEl.innerHTML = '<p class="biblio-free-images-hint">Veuillez saisir un mot-clé.</p>';
      return;
    }

    resultsEl.innerHTML = '<p class="biblio-free-images-hint">Recherche en cours...</p>';

    try {
      // L'API Openverse est publique, sans clé pour un usage basique.
      // On limite à 20 résultats pour ne pas surcharger l'interface.
      const url = `https://api.openverse.org/v1/images/?q=${encodeURIComponent(query)}&page_size=20`;
      const response = await fetch(url);
      if (!response.ok) {
        throw new Error(`Erreur API : ${response.status}`);
      }
      const data = await response.json();
      const results = data.results || [];

      if (results.length === 0) {
        resultsEl.innerHTML = '<p class="biblio-free-images-hint">Aucun résultat trouvé.</p>';
        return;
      }

      // Affiche une grille de vignettes
      resultsEl.innerHTML = `
        <div class="biblio-free-images-grid">
          ${results.map(img => `
            <div class="biblio-free-images-item" title="${this._escapeHtml(img.title || 'Sans titre')}">
              <img src="${img.thumbnail}" alt="${this._escapeHtml(img.title || 'Image')}" loading="lazy" />
              <div class="biblio-free-images-meta">
                <span class="biblio-free-images-license">${img.license || 'CC'}</span>
                <span class="biblio-free-images-creator">${this._escapeHtml(img.creator || 'Inconnu')}</span>
              </div>
              <button class="biblio-free-images-add" data-image-url="${img.url}" data-title="${this._escapeHtml(img.title || 'Image')}" data-creator="${this._escapeHtml(img.creator || '')}">＋ Ajouter</button>
            </div>
          `).join('')}
        </div>
      `;

      // Branche les boutons "Ajouter"
      resultsEl.querySelectorAll('.biblio-free-images-add').forEach(btn => {
        btn.addEventListener('click', () => {
          const imageUrl = btn.dataset.imageUrl;
          const title = btn.dataset.title;
          const creator = btn.dataset.creator;
          this._importFreeImage(imageUrl, title, creator);
        });
      });

    } catch (err) {
      console.error('[biblio] erreur recherche Openverse', err);
      resultsEl.innerHTML = `<p class="biblio-free-images-hint">Erreur : ${err.message}</p>`;
    }
  },

  // ----------------------------------------------------------
  // Importe une image depuis Openverse dans le store
  // ----------------------------------------------------------
  async _importFreeImage(imageUrl, title, creator) {
    try {
      // Récupère l'image pour la stocker en tant que blob local.
      // Cela évite les problèmes de "hotlinking" et garantit la pérennité.
      const response = await fetch(imageUrl);
      if (!response.ok) {
        throw new Error(`Impossible de télécharger l'image (${response.status})`);
      }
      const blob = await response.blob();
      const src = URL.createObjectURL(blob);

      // Ajoute l'asset au store (genre null = "à classer")
      this.store.update(s => {
        s.assets.push({
          id: crypto.randomUUID(),
          name: title || 'Image libre',
          boxId: null, // À classer par l'utilisateur
          tags: ['openverse', 'cc'],
          src: src,
          currentSrc: src,
          variantOf: null,
          variants: [],
          usageCount: 0,
          source: 'openverse',
          created: Date.now(),
          modified: Date.now(),
          // Stocke les infos d'attribution pour référence future
          attribution: {
            creator: creator || 'Inconnu',
            license: 'Creative Commons',
            source: 'Openverse'
          }
        });
      });

      // Ferme la modale
      document.querySelector('.biblio-free-images-backdrop')?.remove();
      window.removeEventListener('keydown', this._freeImagesEscHandler);

      // Notifie (la bibliothèque se re-rend automatiquement via le store)
      this.eventBus.emit('library:import', { count: 1 });

    } catch (err) {
      console.error('[biblio] erreur import image libre', err);
      alert(`Impossible d'importer l'image : ${err.message}`);
    }
  },

  // ----------------------------------------------------------
  // Petite fonction d'échappement HTML (pour les titres/créateurs)
  // ----------------------------------------------------------
  _escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = String(str);
    return div.innerHTML;
  },
  // ----------------------------------------------------------
  // Nettoyage
  // ----------------------------------------------------------
  destroy() {
    this.container.innerHTML = '';
  }
};

export default BibliothequeModule;