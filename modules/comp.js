// ============================================================
// Module Comp — V2
// Ajout d'images depuis la Bibliothèque, déplacement, resize.
// ============================================================

const SVG_NS = 'http://www.w3.org/2000/svg';

import { EMANATAS } from '../core/emanatas.js';
import { buildFontOptionsHTML } from '../core/fonts.js';

const CompModule = {
  container: null,
  store: null,
  eventBus: null,

    currentCaseId: null,
  currentLayerId: null,
  selectedObjectId: null,
  
  // Historique (pile de snapshots JSON pour Undo)
  _history: [],
  _historyRedo: [],
  _historyLimit: 30,

  // Presse-papiers interne (copier / couper / coller dans Comp)
  // Contient { objects: [...], sourceCaseId: '...' }
  // Les objets sont des copies JSON profondes.
  _clipboard: null,

  // Set d'ids de calques dépliés
  _expandedLayers: new Set(),
  
  // Drag & drop des calques
  _dragLayerId: null,
  _dropTargetLayerId: null,
  _dropPosition: null, // 'above' ou 'below'
  
    // Drag & drop des objets dans un calque
  _dragObjectId: null,
  // IDs des objets en cours de drag. Si l'objet dragué fait partie
  // de _multiSelection, contient tous les IDs sélectionnés (drag
  // groupé vers un autre calque). Sinon contient juste [_dragObjectId].
  _dragObjectIds: null,
  _dropTargetObjectId: null,
  _dropObjectPosition: null, // 'above' ou 'below'
  _dropObjectLayerId: null,

  // Polyligne persistante (clic-clic-clic…)
  _polylineActive: false,
  _polylinePaused: false,   // true pendant la fenêtre "Fermer la forme ?"
  _polylinePoints: null,
  _polylineLayer: null,
  _polylineCase: null,
  _polylineToSvg: null,
  _polylinePreview: null,
  _polylineDot: null,
  _polylinePreviewLine: null,
  _polylineCursor: null,
  _polylineMoveHandler: null,
  _polylineClickHandler: null,
  _polylineRightClickHandler: null,
  _polylineEscHandler: null,

  // Outils de dessin
  drawTool: 'select',
   _showContext: false,   // affiche les autres cases en arrière-plan
  // Mode sélection multiple (dans Comp)
  _multiSelectMode: false,
  _multiSelection: new Set(),

  // Mode "multi-tracé" : si true, l'outil de dessin reste actif
  // après chaque tracé (ligne, rectangle, ovale, brush, polyligne,
  // bulle libre) au lieu de repasser en mode Sélection. Ne s'applique
  // PAS aux créations ponctuelles (bulle, texte, image, émanata)
  // qui ouvrent toujours un objet pour édition immédiate.
  _multiTraceMode: false,
  drawColor: '#1e1e2e',
  drawWidth: 3,
  isDrawing: false,
  fillColor: '#ffffff',

  // Zoom
  zoom: 1,

  stageEl: null,
  svgEl: null,
  layersListEl: null,
  previewEl: null,
  infoEl: null,
  propsEl: null,

  GENRES: ["personnage", "décor", "objet", "animal", "autre"],

  // ----------------------------------------------------------
  // INIT
  // ----------------------------------------------------------
  init(container, store, eventBus) {
    this.container = container;
    this.store = store;
    this.eventBus = eventBus;

    this.renderLayout();

    this.eventBus.on('comp:open-request', ({ caseId }) => {
      this.openCase(caseId);
    });
    // Fit à l'entrée dans l'onglet Comp.
    // On utilise requestAnimationFrame pour laisser le navigateur
    // calculer les dimensions (clientWidth peut être 0 si la colonne
    // vient juste d'être affichée).
    this.eventBus.on('space:changed', ({ space }) => {
      if (space !== 'comp') return;
      requestAnimationFrame(() => this.fitToWindow());
    });
        // Recalcule les largeurs de colonnes au resize de la fenêtre
    window.addEventListener('resize', () => {
      requestAnimationFrame(() => this._updateCompViewportWidth());
    });
    // Observer les changements de taille du stage-col pour
    // recalculer les marges de centrage du wrapper. Se déclenche
    // au resize de la fenêtre ET à l'ouverture/fermeture d'un
    // tiroir (les colonnes latérales changent de largeur, donc
    // la largeur du stage-col change aussi).
    if (this.stageColEl && typeof ResizeObserver !== 'undefined') {
      this._colResizeObserver = new ResizeObserver(() => {
        if (this.currentCaseId) {
          const c = this.store.getCase(this.currentCaseId);
          if (c) this._updateWrapperSize(c);
        }
      });
      this._colResizeObserver.observe(this.stageColEl);
    }
    // Écoute la demande d'insertion d'image (venant de l'Album,
    // quand on était passé par Comp avec un Album vide).
    this.eventBus.on('comp:insert-image-request', ({ caseId, assetId }) => {
      if (!caseId || !assetId) return;
      
      // Ouvre la case cible
      this.openCase(caseId);
      
      // Attend que le rendu soit terminé pour insérer l'image.
      // On attend 2 frames (une pour le render, une pour la fin
      // du calcul de layout) pour être sûr que la case est prête.
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          if (this.currentCaseId === caseId) {
            // Vérifie qu'un calque existe, sinon en crée un
            const c = this.store.getCase(caseId);
            if (c && (!c.layers || c.layers.length === 0)) {
              this.store.update(() => {
                c.layers = [ this._createLayer(0, 'drawing', 'Calque 1') ];
              });
            }
            if (c && !this.currentLayerId) {
              const top = c.layers.reduce((a, b) => (a.order > b.order ? a : b), c.layers[0]);
              this.currentLayerId = top.id;
            }
            this.addImageObject(assetId);
            this.store.update(() => {}); // force la sauvegarde
          }
        });
      });
    });

    // Note : on ne supprime PLUS la variable via space:changed, car
    // ça créait une course avec le clic sur "Case" (l'événement
    // pouvait être émis avant que _sendToComp n'ait lu la variable).
    // La variable est consommée uniquement dans _sendToComp.
      // Raccourcis clavier (Suppr, Ctrl+Z, flèches)
    this._keyHandler = (e) => {
      if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.tagName === 'SELECT') return;
      if (e.target.isContentEditable) return;

      // N'agit que si l'onglet Comp est actif
      const compTab = document.querySelector('.tab-btn[data-space="comp"]');
      if (!compTab || !compTab.classList.contains('active')) return;
      
            // Touche M : toggle du mode multi-tracé.
      if ((e.key === 'm' || e.key === 'M') && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const target = e.target;
        // Ignore si le focus est dans un champ (sinon "m" tape dans le champ)
        if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT') return;
        if (target.isContentEditable) return;
        e.preventDefault();
        this._multiTraceMode = !this._multiTraceMode;
        const btn = this.container.querySelector('.comp-multi-trace-btn');
        if (btn) btn.classList.toggle('active', this._multiTraceMode);
        return;
      }

      // Touche H : toggle de l'outil main (navigation dans la case zoomée).
      if ((e.key === 'h' || e.key === 'H') && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const target = e.target;
        if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT') return;
        if (target.isContentEditable) return;
        e.preventDefault();
        this._togglePanMode();
        return;
      }

      // Ctrl+Z (ou Cmd+Z sur Mac) → Annuler
      if ((e.ctrlKey || e.metaKey) && (e.key === 'z' || e.key === 'Z') && !e.shiftKey) {
        e.preventDefault();
        this.undo();
        return;
      }

      // Ctrl+Y (ou Cmd+Shift+Z) → Refaire
      if ((e.ctrlKey || e.metaKey) && (e.key === 'y' || e.key === 'Y') && !e.shiftKey) {
        e.preventDefault();
        this.redo();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && (e.key === 'z' || e.key === 'Z') && e.shiftKey) {
        e.preventDefault();
        this.redo();
        return;
      }

      // Ctrl+C / Cmd+C → Copier
      if ((e.ctrlKey || e.metaKey) && (e.key === 'c' || e.key === 'C') && !e.shiftKey) {
        e.preventDefault();
        this.copySelection();
        return;
      }

      // Ctrl+X / Cmd+X → Couper
      if ((e.ctrlKey || e.metaKey) && (e.key === 'x' || e.key === 'X') && !e.shiftKey) {
        e.preventDefault();
        this.cutSelection();
        return;
      }

      // Ctrl+V / Cmd+V → Coller
      if ((e.ctrlKey || e.metaKey) && (e.key === 'v' || e.key === 'V') && !e.shiftKey) {
        e.preventDefault();
        this.pasteClipboard();
        return;
      }

      // En mode multi-select : Delete supprime toute la sélection
      if ((e.key === 'Delete' || e.key === 'Backspace')
          && this._multiSelectMode
          && this._multiSelection.size > 0) {
        e.preventDefault();
        this._deleteMultiSelection();
        return;
      }

      // Échap : sortir du mode multi-select
      if (e.key === 'Escape' && this._multiSelectMode) {
        e.preventDefault();
        this._toggleMultiSelectMode();
        return;
      }

      // Suppr / Backspace → supprimer l'objet sélectionné
      if ((e.key === 'Delete' || e.key === 'Backspace') && this.selectedObjectId) {
        e.preventDefault();
        this.deleteSelectedObject();
        return;
      }

      // Flèches → déplacer l'objet sélectionné
      if (this.selectedObjectId && ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) {
        e.preventDefault();

        // Détermine le pas :
        // - Alt → 1 px (fin)
        // - Maj → 50 px (rapide)
        // - sinon → 10 px (normal)
        let step = 10;
        if (e.altKey) step = 1;
        else if (e.shiftKey) step = 50;

        let dx = 0, dy = 0;
        if (e.key === 'ArrowUp')    dy = -step;
        if (e.key === 'ArrowDown')  dy = step;
        if (e.key === 'ArrowLeft')  dx = -step;
        if (e.key === 'ArrowRight') dx = step;

        this._moveSelectedObjectBy(dx, dy);
      }
    };
    window.addEventListener('keydown', this._keyHandler);
  },

  // ----------------------------------------------------------
  // Layout
  // ----------------------------------------------------------
  renderLayout() {
    this.container.innerHTML = `
      <div class="comp-root">
        <div class="comp-topbar">
          <div class="comp-topbar-main">
            <button data-comp-zoom="out" title="Zoom arrière">−</button>
            <span class="comp-zoom-label">100 %</span>
            <button data-comp-zoom="in" title="Zoom avant">+</button>
            <div class="custom-slider comp-zoom-slider" data-min="10" data-max="400" data-value="100" title="Zoom">
              <div class="custom-slider-track">
                <div class="custom-slider-fill"></div>
              </div>
              <div class="custom-slider-thumb"></div>
            </div>
            <button data-comp-zoom="reset" title="Zoom 100 %">⟲ 100 %</button>
            <button data-comp-zoom="fit" title="Ajuster à la fenêtre" class="comp-zoom-fit">
              <span class="comp-zoom-fit-icon">⤢</span>
              <span class="comp-zoom-fit-label">Ajuster</span>
            </button>
            <button class="comp-pan-btn" data-action="toggle-pan" title="Outil main (H) : naviguer dans la case zoomée">
              <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" style="display:block;">
                <path d="M18 11V6a2 2 0 0 0-4 0v5"/>
                <path d="M14 10V4a2 2 0 0 0-4 0v6"/>
                <path d="M10 10.5V6a2 2 0 0 0-4 0v8"/>
                <path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15"/>
              </svg>
            </button>
            <button class="comp-context-btn" data-action="toggle-context" title="Voir le contexte (autres cases)">👁</button>
            <button class="comp-export-case-btn" data-action="export-case" title="Enregistrer cette case comme image dans l'Album">
              <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="display:block;">
                <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/>
                <circle cx="12" cy="13" r="4"/>
              </svg>
            </button>
          </div>
          <div class="comp-topbar-undo-redo">
            <button data-action="undo" title="Annuler (Ctrl+Z)" disabled>
              <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="display:block;">
                <path d="M3 7v6h6"/>
                <path d="M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13"/>
              </svg>
            </button>
            <button data-action="redo" title="Refaire (Ctrl+Y)" disabled>
              <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="display:block;">
                <path d="M21 7v6h-6"/>
                <path d="M3 17a9 9 0 0 1 9-9 9 9 0 0 1 6 2.3L21 13"/>
              </svg>
            </button>
          </div>
        </div>

        <div class="comp-body">
          <div class="comp-left-wrapper" data-side="left">
            <div class="comp-tools-col">
            <!-- Rangée : Sélection + Multi-select, puis +Image en dessous -->
            <div class="comp-top-tools-row">
            <button class="comp-tool-select active" data-drawtool="select" title="Sélectionner / déplacer">
  <span class="comp-tool-select-icon">
    <svg viewBox="0 0 16 16" width="18" height="18" fill="currentColor" style="display:block;">
      <path d="M3 1.5 L3 12 L6 9 L8 13 L10 12 L8 8 L12 8 Z" stroke="#000000" stroke-width="0.8" stroke-linejoin="round"/>
    </svg>
  </span>
  <span class="comp-tool-select-label">Sélect.</span>
</button>
              <button class="comp-tool-multiselect" data-action="toggle-multi-select" title="Mode sélection multiple (drag sur le fond)">
                <span class="comp-tool-multiselect-icon">
                  <span class="icon-select-multi" aria-hidden="true"></span>
                </span>
                <span class="comp-tool-multiselect-label">Mult.</span>
              </button>
            </div>
            <button class="comp-tool-import" data-action="import-image" title="Importer une image dans la case">
              <img src="assets/icon-import-image.svg" alt="" class="comp-tool-import-icon">
              <span class="comp-tool-import-label">+ Image</span>
            </button>
            <!-- ================= TIROIR : Outils de dessin ================= -->
            <div class="comp-drawer" data-drawer="drawing">
              <button class="comp-drawer-header" data-action="toggle-drawer" data-drawer-id="drawing">
                <span class="comp-drawer-arrow">▼</span>
                <span class="comp-drawer-title">Outils de dessin</span>
              </button>
              <div class="comp-drawer-body">
                <p class="comp-tools-hint">Créez ou sélectionnez un calque de dessin pour activer ces outils.</p>
            <button class="comp-multi-trace-btn" type="button"
                    title="Mode multi-tracé : garder l'outil actif après chaque tracé">
              ⎯⎯ Multi-tracé
            </button>
            <div class="comp-tools-grid">
  <button data-drawtool="brush" title="Main levée">✏️</button>
  <button data-drawtool="line" title="Ligne droite">╱</button>
  <button data-drawtool="polyline" class="comp-tool-polyline" title="Lignes bout à bout"></button>
  <button data-drawtool="rect" title="Rectangle">▭</button>
  <button data-drawtool="ellipse" title="Ovale">◯</button>
  <button data-drawtool="eraser" class="comp-tool-eraser" title="Gomme"></button>
</div>
              </div>
            </div>

            <!-- ================= TIROIR : Bulles ================= -->
            <div class="comp-drawer" data-drawer="bubbles">
              <button class="comp-drawer-header" data-action="toggle-drawer" data-drawer-id="bubbles">
                <span class="comp-drawer-arrow">▼</span>
                <span class="comp-drawer-title">Bulles</span>
              </button>
              <div class="comp-drawer-body">
                <div class="comp-tools-grid comp-bubbles-grid">
                  <button data-bubbletool="oval" title="Créer une bulle ovale">
                    <img src="assets/bulle%20ovale.svg" alt="" class="comp-bubble-icon">
                  </button>
                  <button data-bubbletool="rect" title="Créer une bulle rectangulaire">
                    <img src="assets/bulle-carr%C3%A9e.svg" alt="" class="comp-bubble-icon">
                  </button>
                  <button data-bubbletool="thought" title="Créer une bulle pensée">
                    <img src="assets/bulle-pens%C3%A9e.svg" alt="" class="comp-bubble-icon">
                  </button>
                  <button data-bubbletool="freebubble" title="Bulle libre (dessin à main levée)">
                    <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" stroke-linecap="round" style="display:block;margin:auto;">
                      <path d="M7 9
                               C8 6, 11 4.5, 14 5
                               C17 5.5, 19.5 7.5, 20 10.5
                               C20.5 13, 19 15.5, 16 17
                               C13 18.5, 9 19, 7 17.5
                               C5.5 16.5, 5 15, 6 13.5
                               C5 12, 5.5 10, 7 9 Z"/>
                    </svg>
                  </button>
                  <button data-texttool="text" title="Créer un texte">
                    <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" style="display:block;margin:auto;">
                      <path d="M5 5 L19 5 M12 5 L12 19 M9 19 L15 19"/>
                    </svg>
                  </button>
                  <button data-bubbletool="star" title="Créer une bulle étoilée">
                    <img src="assets/bulle-etoile.svg" alt="" class="comp-bubble-icon">
                  </button>
                </div>
               </div>
            </div>
                        <!-- ================= TIROIR : Émanatas ================= -->
            <div class="comp-drawer" data-drawer="emanatas">
              <button class="comp-drawer-header" data-action="toggle-drawer" data-drawer-id="emanatas">
                <span class="comp-drawer-arrow">▼</span>
                <span class="comp-drawer-title">Émanatas</span>
              </button>
              <div class="comp-drawer-body">
                <div class="comp-tools-grid comp-bubbles-grid">
                 ${EMANATAS.map(e => `
  <button data-emanatatool="${e.id}" title="${e.name}">
    <svg viewBox="${e.viewBox}" style="width:24px; height:24px; display:block; margin:auto;">
       <path d="${e.inner}" fill="${e.defaultFill || 'currentColor'}" opacity="${e.defaultFill ? 1 : 0.3}" />
       <path d="${e.outer}" fill="none" stroke="${e.defaultStroke || 'currentColor'}" stroke-width="1.5" stroke-linejoin="round" />
    </svg>
  </button>
`).join('')}
                </div>
              </div>
            </div>
            </div>
          </div>

          <div class="comp-stage-col">
            <div class="comp-stage-wrapper">
              <div class="comp-stage"></div>
            </div>
          </div>

          <div class="comp-right-wrapper" data-side="right">
            <div class="comp-right-col">
            <!-- ================= TIROIR : Calques ================= -->
            <div class="comp-drawer comp-drawer-right" data-drawer="layers">
              <button class="comp-drawer-header" data-action="toggle-drawer" data-drawer-id="layers">
                <span class="comp-drawer-arrow">▼</span>
                <span class="comp-drawer-title">Calques</span>
              </button>
              <div class="comp-drawer-body comp-drawer-body-tight">
                <div class="comp-layers-list"></div>
                <div class="comp-panel-actions">
                  <button data-action="add-layer">＋ Ajouter</button>
                  <button data-action="remove-layer">🗑 Supprimer</button>
                </div>
              </div>
            </div>

            <!-- ================= TIROIR : Réglages ================= -->
            <div class="comp-drawer comp-drawer-right" data-drawer="props">
              <button class="comp-drawer-header" data-action="toggle-drawer" data-drawer-id="props">
                <span class="comp-drawer-arrow">▼</span>
                <span class="comp-drawer-title">Réglages</span>
              </button>
              <div class="comp-drawer-body comp-drawer-body-tight">
                <div class="comp-props-content"></div>
              </div>
            </div>   

            <!-- ================= TIROIR : Outils texte ================= -->
            <div class="comp-drawer comp-drawer-right" data-drawer="text-tools">
              <button class="comp-drawer-header" data-action="toggle-drawer" data-drawer-id="text-tools">
                <span class="comp-drawer-arrow">▼</span>
                <span class="comp-drawer-title">Outils texte</span>
              </button>
              <div class="comp-drawer-body comp-drawer-body-tight">
                <div class="comp-props-content"></div>
              </div>
            </div>
                       <!-- ================= TIROIR : Actions ================= -->
            <div class="comp-drawer comp-drawer-right" data-drawer="actions">
              <button class="comp-drawer-header" data-action="toggle-drawer" data-drawer-id="actions">
                <span class="comp-drawer-arrow">▼</span>
                <span class="comp-drawer-title">Actions</span>
              </button>
              <div class="comp-drawer-body comp-drawer-body-tight">
                <div class="comp-actions-content"></div>
              </div>
            </div>          
           </div>
          </div>
        </div>
      </div>
    `;

    this.stageWrapperEl = this.container.querySelector('.comp-stage-wrapper');
    this.stageEl = this.container.querySelector('.comp-stage');
    this.stageColEl = this.container.querySelector('.comp-stage-col');
    this.layersListEl = this.container.querySelector('.comp-layers-list');

    // --- Outil main : drag sur le stage-col pour naviguer ---
    if (this.stageColEl) {
      this.stageColEl.addEventListener('mousedown', (e) => {
        if (!this._panMode) return;
        if (e.button !== 0) return;
        e.preventDefault();
        this._startPanDrag(e);
      });
    }

    // --- Bouton toggle "Main" ---
    const panBtn = this.container.querySelector('[data-action="toggle-pan"]');
    if (panBtn) {
      panBtn.addEventListener('click', () => this._togglePanMode());
    }

    // --- Désactivation automatique du pan ---
    // Dès qu'on clique sur un bouton d'outil (colonne gauche ou droite),
    // on sort du mode main. Ça évite d'être bloqué en mode navigation
    // alors qu'on veut dessiner, ajouter un calque, changer de tiroir…
    this.container.addEventListener('click', (e) => {
      if (!this._panMode) return;
      const btn = e.target.closest('button');
      if (!btn) return;
      // Le bouton main lui-même est géré par son propre listener
      if (btn.dataset.action === 'toggle-pan') return;
      // On ignore la topbar (zoom, contexte, undo/redo…) : ce sont
      // des actions ponctuelles, pas des changements d'outil.
      if (btn.closest('.comp-topbar')) return;
      // Tout bouton des colonnes outils/panneaux désactive le pan.
      if (btn.closest('.comp-tools-col') || btn.closest('.comp-right-col')) {
        this._togglePanMode();
      }
    });

    // --- Désactivation automatique du pan ---
    // Dès qu'on clique sur un bouton d'outil (colonne gauche ou droite),
    // on sort du mode main. Ça évite d'être bloqué en mode navigation
    // alors qu'on veut dessiner, ajouter un calque, changer de tiroir…
    this.container.addEventListener('click', (e) => {
      if (!this._panMode) return;
      const btn = e.target.closest('button');
      if (!btn) return;
      // Le bouton main lui-même est géré par son propre listener
      if (btn.dataset.action === 'toggle-pan') return;
      // On ignore la topbar (zoom, contexte, undo/redo…) : ce sont
      // des actions ponctuelles, pas des changements d'outil.
      if (btn.closest('.comp-topbar')) return;
      // Tout bouton des colonnes outils/panneaux désactive le pan.
      if (btn.closest('.comp-tools-col') || btn.closest('.comp-right-col')) {
        this._togglePanMode();
      }
    });
    this.infoEl = null;
    this.propsEl = this.container.querySelector('[data-drawer="props"] .comp-props-content');
    this.textPropsEl = this.container.querySelector('[data-drawer="text-tools"] .comp-props-content');
    this.actionsEl = this.container.querySelector('.comp-actions-content');

    this.container.querySelector('[data-action="undo"]').addEventListener('click', () => {
      this.undo();
    });

    this.container.querySelector('[data-action="add-layer"]').addEventListener('click', (e) => {
      this.openAddLayerMenu(e.currentTarget);
    });
    this.container.querySelector('[data-action="remove-layer"]').addEventListener('click', () => {
      this.removeLayer();
    });
    // Branchement robuste du bouton "Importer une image" :
    // un seul écouteur sur toute la colonne outils, qui réagit
    // à n'importe quel clic sur un bouton marqué "import-image".
    // Ainsi, même si le bouton est déplacé dans le HTML, le clic
    // est toujours capté.
    const toolsColEl = this.container.querySelector('.comp-tools-col');
    if (toolsColEl) {
      toolsColEl.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-action="import-image"]');
        if (!btn) return;
        e.preventDefault();
        e.stopPropagation();
        console.log('[comp] clic sur "Importer une image" détecté');
        this._openImageImportForCurrentLayer();
      });
    }

    const toolsCol = this.container.querySelector('.comp-tools-col');

    // Bouton "Multi-tracé" : toggle de mode. Quand actif, l'outil
    // de dessin reste sélectionné après chaque tracé (ligne, rect,
    // ellipse, brush, polyligne, bulle libre). Voir aussi les
    // appels conditionnels à _activateSelectTool() dans les
    // handlers de tracé ci-dessous.
    const multiTraceBtn = this.container.querySelector('.comp-multi-trace-btn');
    if (multiTraceBtn) {
      multiTraceBtn.addEventListener('click', () => {
        this._multiTraceMode = !this._multiTraceMode;
        multiTraceBtn.classList.toggle('active', this._multiTraceMode);
        console.log('[comp] mode multi-tracé :', this._multiTraceMode ? 'ON' : 'OFF');
      });
    }

    toolsCol.querySelectorAll('button[data-drawtool]').forEach(btn => {
        // --- Branchement des en-têtes de tiroirs (ouvrir / fermer) ---
    this.container.querySelectorAll('.comp-drawer-header').forEach(header => {
      header.addEventListener('click', (e) => {
        e.preventDefault();
        const drawer = header.closest('.comp-drawer');
        if (!drawer) return;
        drawer.classList.toggle('closed');
      });
    });
      btn.addEventListener('click', () => {
        if (btn.disabled) return;
        this.drawTool = btn.dataset.drawtool;
        toolsCol.querySelectorAll('button[data-drawtool]').forEach(b =>
          b.classList.toggle('active', b === btn)
        );
        this._updateStageCursor();
      });
    });

    const colorInput = this.container.querySelector('#comp-draw-color');
    if (colorInput) {
      this.drawColor = colorInput.value;
      colorInput.addEventListener('input', () => {
        this.drawColor = colorInput.value;
      });
    }
    const widthInput = this.container.querySelector('#comp-draw-width');
    if (widthInput) {
      this.drawWidth = Math.max(1, +widthInput.value || 1);
      widthInput.addEventListener('input', () => {
        this.drawWidth = Math.max(1, +widthInput.value || 1);
      });
    }
    // Boutons de bulles
    const bubblesCol = this.container.querySelector('[data-drawer="bubbles"]');
    if (bubblesCol) {
      bubblesCol.querySelectorAll('button[data-bubbletool]').forEach(btn => {
        btn.addEventListener('click', () => {
          if (btn.disabled) return;
          if (btn.dataset.bubbletool === 'freebubble') {
            // Active l'outil de dessin libre
            this.drawTool = 'freebubble';
            toolsCol.querySelectorAll('button[data-drawtool]').forEach(b =>
              b.classList.toggle('active', false)
            );
            this._updateStageCursor();
          } else {
            this.createBubble(btn.dataset.bubbletool);
          }
        });
      });
    }
        // Boutons d'émanatas
    const emanatasCol = this.container.querySelector('[data-drawer="emanatas"]');
    if (emanatasCol) {
      emanatasCol.querySelectorAll('button[data-emanatatool]').forEach(btn => {
        btn.addEventListener('click', () => {
          if (btn.disabled) return;
          this.createEmanata(btn.dataset.emanatatool);
        });
      });
    }
        // Bouton "Créer un texte"
    const textBtn = this.container.querySelector('button[data-texttool="text"]');
    if (textBtn) {
      textBtn.addEventListener('click', () => {
        if (textBtn.disabled) return;
        this.createTextObject();
      });
    }

    const zoombar = this.container.querySelector('.comp-topbar');
    zoombar.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-comp-zoom]');
      if (!btn) return;
      const a = btn.dataset.compZoom;

      if (a === 'fit') { this.fitToWindow(); return; }

      const anchor = this._getSelectionAnchorClient() || this._getViewportCenterClient();
      if (!anchor) return;

      let newZoom;
      if (a === 'in') newZoom = this.zoom * 1.2;
      else if (a === 'out') newZoom = this.zoom / 1.2;
      else if (a === 'reset') newZoom = 1;
      else return;

      this._zoomWithAnchor(newZoom, anchor.x, anchor.y);
    });
        const multiSelectBtnEl = this.container.querySelector('[data-action="toggle-multi-select"]');
    if (multiSelectBtnEl) {
      multiSelectBtnEl.addEventListener('click', () => this._toggleMultiSelectMode());
    }

    const contextBtnEl = this.container.querySelector('[data-action="toggle-context"]');
    if (contextBtnEl) {
      contextBtnEl.addEventListener('click', () => {
        this._showContext = !this._showContext;
        contextBtnEl.classList.toggle('active', this._showContext);
        this.render(this.store.getState());
      });
    }

    // Bouton "Exporter la case vers l'Album"
    const exportCaseBtnEl = this.container.querySelector('[data-action="export-case"]');
    if (exportCaseBtnEl) {
      exportCaseBtnEl.addEventListener('click', () => {
        this._exportCaseToAlbum();
      });
    }
    // Slider de zoom custom, identique à celui de Planche.
    // _attachCustomSlider ajoute dynamiquement une méthode
    // setSliderValue() sur l'élément pour permettre de le
    // synchroniser depuis setZoom() sans repasser par l'UI.
    const zoomSlider = zoombar.querySelector('.comp-zoom-slider');
    if (zoomSlider) {
      this._attachCustomSlider(zoomSlider, (value) => {
        const newZoom = value / 100;
        const anchor = this._getSelectionAnchorClient() || this._getViewportCenterClient();
        if (anchor) this._zoomWithAnchor(newZoom, anchor.x, anchor.y);
        else this.setZoom(newZoom);
      });
    }

    const stageCol = this.container.querySelector('.comp-stage-col');
    stageCol.addEventListener('wheel', (e) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.1 : 1 / 1.1;
      const newZoom = Math.min(4, Math.max(0.1, this.zoom * factor));
      this._zoomWithAnchor(newZoom, e.clientX, e.clientY);
    }, { passive: false });
  },

  // ----------------------------------------------------------
  // Calcule et applique les largeurs des colonnes latérales pour
  // que la case reste à ≤ 100 px des colonnes.
  // Si la fenêtre est large, les colonnes absorbent le surplus
  // (elles s'élargissent symétriquement).
  // Si la fenêtre est étroite, les colonnes restent à leur min.
  // ----------------------------------------------------------
   _updateCompViewportWidth() {
    const body = this.container.querySelector('.comp-body');
    if (!body) return;
    const c = this.currentCaseId ? this.store.getCase(this.currentCaseId) : null;
    if (!c) return;

    const availW = body.clientWidth;
    if (availW <= 0) return;

    const leftWrapper = this.container.querySelector('.comp-left-wrapper');
    const rightWrapper = this.container.querySelector('.comp-right-wrapper');
    const leftCollapsed = leftWrapper && leftWrapper.classList.contains('collapsed');
    const rightCollapsed = rightWrapper && rightWrapper.classList.contains('collapsed');

    const minColLeft = leftCollapsed ? 0 : 200;
    const minColRight = rightCollapsed ? 0 : 260;
    const gapTotal = 12 * 2;
    const minVP = 100;

    const caseDisplayW = Math.ceil(c.w * this.zoom);
    const vpDesired = caseDisplayW + 200;

    const availableForCols = availW - gapTotal;
    let colLeft, colRight, vpW;

    if (leftCollapsed || rightCollapsed) {
      // Au moins une colonne est repliée : tout l'espace libéré va au viewport.
      // La case reste centrée dans le viewport, et le fitToWindow (appelé après
      // le toggle) la fera grossir pour remplir le nouvel espace.
      colLeft = minColLeft;
      colRight = minColRight;
      vpW = Math.max(minVP, availableForCols - colLeft - colRight);
    } else if (availableForCols >= vpDesired + minColLeft + minColRight) {
      // Assez de place : viewport = vpDesired, colonnes absorbent l'excès
      const extra = availableForCols - vpDesired - minColLeft - minColRight;
      const totalMin = minColLeft + minColRight;
      const ratioL = minColLeft / totalMin;
      const ratioR = minColRight / totalMin;
      colLeft = Math.floor(minColLeft + extra * ratioL);
      colRight = Math.floor(minColRight + extra * ratioR);
      vpW = vpDesired;
    } else {
      // Pas assez : colonnes min, viewport = ce qui reste
      colLeft = minColLeft;
      colRight = minColRight;
      vpW = Math.max(minVP, availableForCols - minColLeft - minColRight);
    }

    const root = this.container.querySelector('.comp-root');
    if (root) {
      root.style.setProperty('--comp-col1', colLeft + 'px');
      root.style.setProperty('--comp-col2', colRight + 'px');
      root.style.setProperty('--comp-col3', vpW + 'px');
    }
  },
  
  // ----------------------------------------------------------
  // Active / désactive l'outil main (pan).
  // On utilise un overlay transparent (position: absolute,
  // inset: 0, z-index: 9999) qui recouvre TOUT le conteneur en
  // mode pan. C'est plus fiable que pointer-events: none sur
  // les SVG : l'overlay capte tous les mousedown, quelle que
  // soit la cible réelle.
  // ----------------------------------------------------------
  _togglePanMode() {
    this._panMode = !this._panMode;
    const btn = this.container.querySelector('[data-action="toggle-pan"]');
    if (btn) btn.classList.toggle('active', this._panMode);

    // Retire un éventuel overlay existant.
    if (this._panOverlay) {
      this._panOverlay.remove();
      this._panOverlay = null;
    }

    if (this._panMode && this.stageColEl) {
      // Crée l'overlay.
      const ov = document.createElement('div');
      ov.className = 'comp-pan-overlay';
      this.stageColEl.appendChild(ov);
      this._panOverlay = ov;

      // Listener de drag sur l'overlay.
      ov.addEventListener('mousedown', (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        this._startPanDrag(e);
      });

      // Si on active le pan, on repasse en mode sélection pour
      // éviter qu'un tracé ne se déclenche pendant un clic de
      // navigation.
      if (this.drawTool !== 'select') this._activateSelectTool();
    }
  },

  _startPanDrag(e) {
    if (!this.stageColEl) return;
    const startX = e.clientX;
    const startY = e.clientY;
    const startScrollLeft = this.stageColEl.scrollLeft;
    const startScrollTop  = this.stageColEl.scrollTop;

    if (this._panOverlay) this._panOverlay.classList.add('pan-active');

    const onMove = (ev) => {
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      this.stageColEl.scrollLeft = startScrollLeft - dx;
      this.stageColEl.scrollTop  = startScrollTop  - dy;
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      if (this._panOverlay) this._panOverlay.classList.remove('pan-active');
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  },
  
  // ----------------------------------------------------------
  // Renvoie les coordonnées CLIENT (relatives au viewport du
  // navigateur) du centre de l'objet sélectionné, ou null si
  // aucun objet n'est sélectionné.
  // ----------------------------------------------------------
  _getSelectionAnchorClient() {
    if (!this.selectedObjectId || !this.stageEl) return null;
    const found = this._findObject(this.selectedObjectId);
    if (!found) return null;

    const bbox = this._getObjectBBox(found.obj);
    const cxPage = bbox.x + bbox.w / 2;
    const cyPage = bbox.y + bbox.h / 2;

    const stageRect = this.stageEl.getBoundingClientRect();
    return {
      x: stageRect.left + cxPage * this.zoom,
      y: stageRect.top + cyPage * this.zoom
    };
  },

  // ----------------------------------------------------------
  // Renvoie les coordonnées CLIENT du centre du viewport
  // (utilisé comme ancre par défaut quand rien n'est sélectionné).
  // ----------------------------------------------------------
  _getViewportCenterClient() {
    const stageCol = this.container.querySelector('.comp-stage-col');
    if (!stageCol) return null;
    const r = stageCol.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  },

  // ----------------------------------------------------------
  // Applique un nouveau zoom en gardant le point (anchorClientX,
  // anchorClientY) à la même position visuelle dans le viewport.
  // Utilisé par les boutons +/-, le slider et la molette.
  // ----------------------------------------------------------
  _zoomWithAnchor(newZoom, anchorClientX, anchorClientY) {
    const stageCol = this.container.querySelector('.comp-stage-col');
    if (!stageCol || !this.stageEl) { this.setZoom(newZoom); return; }

    const oldZoom = this.zoom;
    const clampedZoom = Math.min(4, Math.max(0.1, newZoom));
    if (Math.abs(clampedZoom - oldZoom) < 0.001) return;

    // Position visuelle du stage AVANT zoom
    const stageRectBefore = this.stageEl.getBoundingClientRect();
    // Coordonnée page (repère du stage, avant mise à l'échelle) sous l'ancre
    const pageX = (anchorClientX - stageRectBefore.left) / oldZoom;
    const pageY = (anchorClientY - stageRectBefore.top) / oldZoom;

    const scrollLeftBefore = stageCol.scrollLeft;
    const scrollTopBefore = stageCol.scrollTop;

    // Applique le zoom (met aussi à jour marginRight/marginBottom)
    this.setZoom(clampedZoom);

    // Position visuelle du stage APRÈS zoom
    const stageRectAfter = this.stageEl.getBoundingClientRect();

    // Décalage nécessaire pour ramener (pageX, pageY) sous l'ancre
    const deltaX = (stageRectAfter.left + pageX * this.zoom) - anchorClientX;
    const deltaY = (stageRectAfter.top + pageY * this.zoom) - anchorClientY;

    stageCol.scrollLeft = scrollLeftBefore + deltaX;
    stageCol.scrollTop = scrollTopBefore + deltaY;
  },

  
  // ----------------------------------------------------------
  // Ajuste le zoom pour que la case ouverte soit entièrement
  // visible dans la zone centrale (.comp-stage-col).
  // Plafonné à 100 % (zoom max = 1).
  // ----------------------------------------------------------
  fitToWindow() {
    if (!this.currentCaseId) return;
    const c = this.store.getCase(this.currentCaseId);
    if (!c) return;

    const stageCol = this.container.querySelector('.comp-stage-col');
    if (!stageCol) return;

    const style = getComputedStyle(stageCol);
    const padX = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
    const padY = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);

    const availW = stageCol.clientWidth - padX;
    const availH = stageCol.clientHeight - padY;

    if (availW <= 0 || availH <= 0) return;

    // On inclut le PAD (débordement gris autour de la case) dans
    // le calcul du zoom. Sans ça, le wrapper (case + 2*PAD) déborde
    // largement du stage, ce qui crée des scrollbars et empêche le
    // centrage. Ici, l'ensemble (case + débordement) tient
    // entièrement dans le stage, donc les marges du wrapper font
    // leur travail de centrage sans scroll parasite.
    const svgPad = this._svgPad || 200;
    const totalW = c.w + 2 * svgPad;
    const totalH = c.h + 2 * svgPad;
    const zoomFit = Math.min(availW / totalW, availH / totalH) * 0.96;

    this.setZoom(zoomFit);

    // Scroll à 0 : le wrapper tient maintenant dans le stage, donc
    // les marges positives le centrent. Pas de scroll nécessaire.
    stageCol.scrollLeft = 0;
    stageCol.scrollTop = 0;

    // Ajuste les colonnes latérales (elles s'élargissent si la fenêtre est large)
    this._updateCompViewportWidth();
  },
    // ----------------------------------------------------------
  // Cadenasse / déverrouille la case courante.
  // L'état est partagé avec Planche (même propriété c.locked).
  // ----------------------------------------------------------
  toggleCaseLock() {
    if (!this.currentCaseId) return;
    const c = this.store.getCase(this.currentCaseId);
    if (!c) return;
    this.store.update(() => {
      c.locked = !c.locked;
      c.modified = true;
    });
    this.render(this.store.getState());
  },

  // ----------------------------------------------------------
  // Met à jour la taille du wrapper et la position du stage
  // pour que le wrapper englobe la case ET son débordement
  // (le PAD du SVG, 200 px de chaque côté dans le repère page).
  // Le stage est positionné à PAD × zoom du bord haut-gauche
  // du wrapper, ce qui fait tomber les débordements gauche et
  // haut pile sur les bords du wrapper.
  // ----------------------------------------------------------
  _updateWrapperSize(c) {
    if (!c || !this.stageWrapperEl || !this.stageEl) return;
    const pad = this._svgPad || 200;
    const w = (c.w + 2 * pad) * this.zoom;
    const h = (c.h + 2 * pad) * this.zoom;
    this.stageWrapperEl.style.width  = w + 'px';
    this.stageWrapperEl.style.height = h + 'px';
    this.stageEl.style.left = (pad * this.zoom) + 'px';
    this.stageEl.style.top  = (pad * this.zoom) + 'px';

    // Centrage manuel : (avail - taille) / 2 si ça tient,
    // sinon 0 pour que le scroll puisse atteindre les 4 bords.
    // Sans ça, margin: auto en flex crée un centrage "négatif"
    // qui rend le bord gauche inaccessible en scroll.
    if (this.stageColEl) {
      const style = getComputedStyle(this.stageColEl);
      const padX = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
      const padY = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
      const availW = this.stageColEl.clientWidth - padX;
      const availH = this.stageColEl.clientHeight - padY;
      this.stageWrapperEl.style.marginLeft = Math.max(0, (availW - w) / 2) + 'px';
      this.stageWrapperEl.style.marginTop  = Math.max(0, (availH - h) / 2) + 'px';
    }
  },

  setZoom(z) {
    this.zoom = Math.min(4, Math.max(0.1, z));

    // On applique le zoom à la scène uniquement.
    // À zoom 1, on retire complètement le transform : cela évite
    // que le navigateur rasterise le contenu avant affichage, ce qui
    // modifie l'aspect du flou.
    if (Math.abs(this.zoom - 1) < 0.001) {
      this.stageEl.style.transform = '';
    } else {
      this.stageEl.style.transform = `scale(${this.zoom})`;
    }
    this.stageEl.style.transformOrigin = 'top left';

    // Le wrapper prend la taille visuelle (case + débordement PAD),
    // et le stage est repositionné à PAD × zoom. Voir _updateWrapperSize.
    const c = this.currentCaseId ? this.store.getCase(this.currentCaseId) : null;
    if (c) this._updateWrapperSize(c);

    // Mise à jour du label
    const label = this.container.querySelector('.comp-zoom-label');
    if (label) label.textContent = Math.round(this.zoom * 100) + ' %';

    // Sync du slider custom (mise à jour visuelle uniquement, ne
    // redéclenche pas onChange → pas de boucle).
    const slider = this.container.querySelector('.comp-zoom-slider');
    if (slider && typeof slider.setSliderValue === 'function') {
      slider.setSliderValue(Math.round(this.zoom * 100));
    }

    this._updateCompViewportWidth();
  },

  // ----------------------------------------------------------
  // Slider custom (identique à celui de Planche).
  // Le slider est un <div class="custom-slider"> contenant :
  //   .custom-slider-track > .custom-slider-fill
  //   .custom-slider-thumb
  // Il lit ses bornes dans data-min / data-max, sa valeur dans
  // data-value. Il expose une méthode setSliderValue(v) sur
  // l'élément DOM pour permettre une mise à jour visuelle depuis
  // setZoom sans déclencher onChange (pas de boucle).
  // ----------------------------------------------------------
  _attachCustomSlider(el, onChange) {
    const fill  = el.querySelector('.custom-slider-fill');
    const thumb = el.querySelector('.custom-slider-thumb');

    const min = +el.dataset.min;
    const max = +el.dataset.max;
    let value = +el.dataset.value;

    const updateVisual = () => {
      const ratio = (value - min) / (max - min);
      fill.style.width = (ratio * 100) + '%';
      thumb.style.left = (ratio * 100) + '%';
    };

    const setFromClientX = (clientX) => {
      const rect = el.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      value = Math.round(min + ratio * (max - min));
      el.dataset.value = value;
      updateVisual();
      onChange(value);
    };

    updateVisual();

    // Clic sur la piste → saute à la position cliquée et permet
    // de continuer en glissant.
    el.addEventListener('mousedown', (e) => {
      e.preventDefault();
      setFromClientX(e.clientX);

      const onMove = (ev) => setFromClientX(ev.clientX);
      const onUp = () => {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    });

    // Méthode exposée pour changer la valeur depuis l'extérieur
    // (utilisée par setZoom).
    el.setSliderValue = (v) => {
      value = Math.max(min, Math.min(max, Math.round(v)));
      el.dataset.value = value;
      updateVisual();
    };
  },

  // ----------------------------------------------------------
  // Ouverture d'une case
  // ----------------------------------------------------------
  openCase(caseId) {
    const c = this.store.getCase(caseId);
    if (!c) {
      this.currentCaseId = null;
      this.currentLayerId = null;
      this.selectedObjectId = null;
      this.render(this.store.getState());
      return;
    }

    // CORRECTIF : l'historique annuler/refaire est propre à une case.
    // On le vide quand on ouvre une AUTRE case, sinon Ctrl+Z / Ctrl+Y
    // pouvaient appliquer le contenu d'une case à une autre.
    if (this.currentCaseId !== caseId) {
      this._history = [];
      this._historyRedo = [];
    }
    this.currentCaseId = caseId;
    this.selectedObjectId = null;
    this.eventBus.emit('image-selected', { assetId: null });

       if (!c.layers || !c.layers.length) {
      this.store.update(() => {
        const layer1 = this._createLayer(0, 'drawing', 'Calque 1');
        c.layers = [ layer1 ];
      });
    }

    // Sélectionne par défaut le calque du haut
    const top = c.layers.reduce((a, b) => (a.order > b.order ? a : b), c.layers[0]);
    this.currentLayerId = top.id;
    
        // Déplie automatiquement TOUS les calques à l'ouverture de la case,
    // pour que l'utilisateur voie immédiatement tous les objets.
    this._expandedLayers.clear();
    for (const layer of c.layers) {
      this._expandedLayers.add(layer.id);
    }

    // Réinitialise le zoom à 100 %

        // Réinitialise le zoom à 100 %
    this.zoom = 1;

    this.render(this.store.getState());

    // Réapplique le zoom (reset)
    this.setZoom(1);

    // Fit à la fenêtre (laisser le DOM se poser avant de mesurer)
    requestAnimationFrame(() => this.fitToWindow());
  },

  
  // ----------------------------------------------------------
  // Capture l'état complet d'une case pour l'historique.
  // CORRECTIF : on mémorise aussi la géométrie de la case
  // (x, y, w, h), l'arc et la forme d'origine. Sans cela,
  // annuler « Ajuster la case à l'image » ou « Ajouter une
  // marge » remettait l'image à sa place mais laissait la case
  // à sa nouvelle taille : la case se retrouvait déformée,
  // avec une bande vide et une image décalée.
  // ----------------------------------------------------------
  _captureCaseSnapshot(c) {
    return JSON.stringify({
      caseId: c.id,
      x: c.x,
      y: c.y,
      w: c.w,
      h: c.h,
      layers: c.layers,
      shape: c.shape,
      stroke: c.stroke,
      arc: c.arc === undefined ? '__none__' : c.arc,
      originalShape: c._originalShape === undefined ? '__none__' : c._originalShape
    });
  },

  // Réapplique un snapshot produit par _captureCaseSnapshot.
  // Compatible avec les anciens snapshots (sans géométrie).
  _applyCaseSnapshot(c, data) {
    if (typeof data.x === 'number') c.x = data.x;
    if (typeof data.y === 'number') c.y = data.y;
    if (typeof data.w === 'number') c.w = data.w;
    if (typeof data.h === 'number') c.h = data.h;
    c.layers = Array.isArray(data.layers) ? data.layers : [];
    c.shape = data.shape;
    c.stroke = data.stroke;
    if ('arc' in data) {
      if (data.arc === '__none__') delete c.arc;
      else c.arc = data.arc;
    }
    if ('originalShape' in data) {
      if (data.originalShape === '__none__') delete c._originalShape;
      else c._originalShape = data.originalShape;
    }
    // Le calque courant doit toujours exister après restauration.
    if (c.layers.length && !c.layers.some(l => l.id === this.currentLayerId)) {
      const top = c.layers.reduce((a, b) => (a.order > b.order ? a : b), c.layers[0]);
      this.currentLayerId = top.id;
    }
  },

  // ----------------------------------------------------------
  // Enregistre un snapshot de la case courante dans l'historique
  // ----------------------------------------------------------
  _pushHistory() {
    if (!this.currentCaseId) return;
    const c = this.store.getCase(this.currentCaseId);
    if (!c) return;

    // Snapshot : copie profonde de la case (JSON)
    const snapshot = this._captureCaseSnapshot(c);

    // Évite les doublons consécutifs (si l'état est identique au précédent)
    if (this._history.length > 0 && this._history[this._history.length - 1].snapshot === snapshot) {
      return;
    }

    this._historyRedo = []; // Toute nouvelle action invalide le redo

    this._history.push({
      caseId: c.id,
      snapshot
    });

    // Limite la taille de l'historique
    if (this._history.length > this._historyLimit) {
      this._history.shift();
    }

    this._updateUndoRedoButtons();
  },

  // ----------------------------------------------------------
  // Sauvegarde l'état actuel dans la pile redo (appelé avant un undo)
  // ----------------------------------------------------------
  _pushRedo() {
    const c = this.store.getCase(this.currentCaseId);
    if (!c) return;
    const snapshot = this._captureCaseSnapshot(c);
    this._historyRedo.push({ caseId: c.id, snapshot });
  },

  undo() {
    if (this._history.length === 0) return;

    // Dépile le dernier snapshot (qui correspond à l'état AVANT l'action)
    const entry = this._history[this._history.length - 1];
    const c = entry ? this.store.getCase(entry.caseId) : null;
    if (!c || entry.caseId !== this.currentCaseId) {
      // Snapshot obsolète (case supprimée ou autre case) : on l'écarte
      // sans rien modifier, plutôt que de corrompre la case ouverte.
      this._history.pop();
      this._updateUndoRedoButtons();
      return;
    }
    this._history.pop();

    // Sauvegarde l'état actuel dans redo
    this._pushRedo();

    // Désactive le mode sculpture de l'objet sélectionné avant restauration
    if (this.selectedObjectId) {
      const found = this._findObject(this.selectedObjectId);
      if (found && found.obj && found.obj.sculpt) {
        found.obj.sculpt.active = false;
      }
    }

    // Restaure l'état
    const data = JSON.parse(entry.snapshot);
    this.store.update(() => {
      this._applyCaseSnapshot(c, data);
      this.selectedObjectId = null;
    });

    // Nettoie la sélection multiple
    if (this._multiSelection.size > 0) {
      const validIds = new Set();
      for (const layer of c.layers || []) {
        for (const obj of (layer.objects || [])) {
          if (this._multiSelection.has(obj.id)) {
            validIds.add(obj.id);
          }
        }
      }
      this._multiSelection = validIds;
    }

    this.render(this.store.getState());
    this._updateUndoRedoButtons();
  },

  redo() {
    if (this._historyRedo.length === 0) return;

    const entry = this._historyRedo[this._historyRedo.length - 1];
    const c = this.store.getCase(this.currentCaseId);
    if (!c || entry.caseId !== c.id) {
      this._historyRedo.pop();
      this._updateUndoRedoButtons();
      return;
    }
    this._historyRedo.pop();

    // Sauvegarde l'état actuel dans history
    const currentSnapshot = this._captureCaseSnapshot(c);
    this._history.push({ caseId: c.id, snapshot: currentSnapshot });

    if (this.selectedObjectId) {
      const found = this._findObject(this.selectedObjectId);
      if (found && found.obj && found.obj.sculpt) {
        found.obj.sculpt.active = false;
      }
    }

    const data = JSON.parse(entry.snapshot);
    this.store.update(() => {
      this._applyCaseSnapshot(c, data);
      this.selectedObjectId = null;
    });

    this.render(this.store.getState());
    this._updateUndoRedoButtons();
  },
  
    _updateUndoRedoButtons() {
    const undoBtn = this.container.querySelector('[data-action="undo"]');
    const redoBtn = this.container.querySelector('[data-action="redo"]');
    if (undoBtn) undoBtn.disabled = this._history.length === 0;
    if (redoBtn) redoBtn.disabled = this._historyRedo.length === 0;
  },
  
  // ----------------------------------------------------------
  // Force l'outil Sélection comme outil actif.
  // Utilisé après la création d'un objet : on veut pouvoir
  // immédiatement le déplacer/redimensionner.
  // ----------------------------------------------------------
  _activateSelectTool() {
    this.drawTool = 'select';
    const toolsCol = this.container.querySelector('.comp-tools-col');
    if (!toolsCol) return;
    toolsCol.querySelectorAll('button[data-drawtool]').forEach(b => {
      b.classList.toggle('active', b.dataset.drawtool === 'select');
    });
    this._updateStageCursor();
  },

  _updateStageCursor() {
    const c = this.store.getCase(this.currentCaseId);
    if (!c) return;
    const isEraser = this.drawTool === 'eraser';
    const isSelect = this.drawTool === 'select';

    // Curseur crosshair dès qu'un outil de dessin est actif,
    // indépendamment du type du calque.
    this.stageEl.classList.toggle('draw-mode', !isSelect && !isEraser);
    this.stageEl.classList.toggle('erase-mode', isEraser);

    if (this.svgEl) {
      this.svgEl.classList.toggle('eraser-active', isEraser);
      // En mode outil de dessin (pas select, pas gomme) : on désactive
      // les hits des objets pour laisser le SVG recevoir tous les clics
      const blockObjects = !isSelect && !isEraser;
      this.svgEl.classList.toggle('drawing-active', blockObjects);
    }
  },

  // ----------------------------------------------------------
  // Génère un nom de calque unique pour un type donné
  // (Image 1, Image 2, Dessin 1, Dessin 2, …)
  // Prend le plus petit numéro libre.
  // ----------------------------------------------------------
  _generateLayerName(c, type) {
    // Nom unifié : « Calque N ». On prend le plus petit numéro libre
    // parmi tous les calques existants, sans distinction de type.
    const existing = new Set((c.layers || []).map(l => l.name));
    let i = 1;
    while (existing.has('Calque ' + i)) i++;
    return 'Calque ' + i;
  },
  // ----------------------------------------------------------
  // Calques
  // ----------------------------------------------------------
   _createLayer(order, type = 'image', name = null) {
    return {
      id: crypto.randomUUID(),
      name: name || ('Calque ' + (order + 1)),
      order: order,
      type: type,
      visible: true,
      locked: false,
      opacity: 1.0,
      objects: []
    };
  },

  // ----------------------------------------------------------
  // Ajout d'un calque : simple, direct, sans choix de type.
  // (L'ancienne distinction image / dessin n'a plus cours :
  //  tous les calques peuvent contenir n'importe quel objet.)
  // ----------------------------------------------------------
  openAddLayerMenu() {
    this.addLayer('drawing');
  },

  closeAddLayerMenu() {
    if (this._addMenuEl) {
      this._addMenuEl.remove();
      this._addMenuEl = null;
    }
    if (this._addMenuOutside) {
      document.removeEventListener('mousedown', this._addMenuOutside);
      this._addMenuOutside = null;
    }
  },

  addLayer(type = 'image') {
    const c = this.store.getCase(this.currentCaseId);
    if (!c) return;
    const maxOrder = c.layers.length ? Math.max(...c.layers.map(l => l.order)) : -1;
    const name = this._generateLayerName(c, type);
    const layer = this._createLayer(maxOrder + 1, type, name);
    this.store.update(() => {
      c.layers.push(layer);
      c.modified = true;
    });
    this.currentLayerId = layer.id;
    this.selectedObjectId = null;
    this.eventBus.emit('image-selected', { assetId: null });
    this.render(this.store.getState());
  },
  removeLayer() {
    const c = this.store.getCase(this.currentCaseId);
    if (!c) return;
    if (c.layers.length <= 1) return;

    const idToRemove = this.currentLayerId;
    this.store.update(() => {
      c.layers = c.layers.filter(l => l.id !== idToRemove);
      c.modified = true;
    });

    const remaining = c.layers;
    const top = remaining.reduce((a, b) => (a.order > b.order ? a : b), remaining[0]);
    this.currentLayerId = top.id;
    this.selectedObjectId = null;
    this.render(this.store.getState());
  },

  selectLayer(layerId) {
    this.currentLayerId = layerId;
    // On désélectionne tout objet : la sélection ne peut pas persister
    // d'un calque à l'autre.
    this._deselectObject();
  },

  // ----------------------------------------------------------
  // Renommage d'un calque (double-clic sur le nom)
  // ----------------------------------------------------------
  _startRenameLayer(layerId, nameEl) {
    const c = this.store.getCase(this.currentCaseId);
    if (!c) return;
    const layer = c.layers.find(l => l.id === layerId);
    if (!layer) return;

    // On remplace le texte par un input
    const input = document.createElement('input');
    input.type = 'text';
    input.value = layer.name;
    input.className = 'comp-layer-rename';
    input.style.cssText = 'flex:1;padding:2px 4px;font-size:13px;border:1px solid #3b82f6;border-radius:4px;';

    nameEl.replaceWith(input);
    input.focus();
    input.select();

    const commit = () => {
      const newName = input.value.trim() || layer.name;
      this.store.update(() => {
        layer.name = newName;
        c.modified = true;
      });
      this.render(this.store.getState());
    };

    input.addEventListener('blur', commit);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        input.blur();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        input.value = layer.name;
        input.blur();
      }
    });
  },

  moveLayer(layerId, direction) {
    const c = this.store.getCase(this.currentCaseId);
    if (!c) return;
    const layer = c.layers.find(l => l.id === layerId);
    if (!layer) return;

    const sorted = [...c.layers].sort((a, b) => a.order - b.order);
    const idx = sorted.findIndex(l => l.id === layerId);
    let swapIdx = idx + direction;
    if (swapIdx < 0 || swapIdx >= sorted.length) return;

    const other = sorted[swapIdx];
    this._pushHistory();
    this.store.update(() => {
      const tmp = layer.order;
      layer.order = other.order;
      other.order = tmp;
      c.modified = true;
    });
    this.render(this.store.getState());
  },
  
  
  // ----------------------------------------------------------
  // Déplace un calque à une nouvelle position dans la pile
  // (utilisé par le drag & drop)
  // position : 'above' ou 'below' par rapport à targetLayerId
  // ----------------------------------------------------------
  moveLayerToPosition(dragLayerId, targetLayerId, position) {
    if (dragLayerId === targetLayerId) return;

    const c = this.store.getCase(this.currentCaseId);
    if (!c) return;

    const layers = [...c.layers].sort((a, b) => a.order - b.order);
    const dragLayer = layers.find(l => l.id === dragLayerId);
    const targetLayer = layers.find(l => l.id === targetLayerId);
    if (!dragLayer || !targetLayer) return;

    // Retire le calque déplacé de la liste
    const filtered = layers.filter(l => l.id !== dragLayerId);

    // Trouve l'index du calque cible dans la liste filtrée
    let targetIndex = filtered.findIndex(l => l.id === targetLayerId);
    if (targetIndex === -1) return;

    // Insère au-dessus ou en-dessous
    if (position === 'above') {
      filtered.splice(targetIndex + 1, 0, dragLayer);
    } else {
      filtered.splice(targetIndex, 0, dragLayer);
    }

    // Recalcule les ordres
    this._pushHistory();
    this.store.update(() => {
      filtered.forEach((l, i) => { l.order = i; });
      c.modified = true;
    });
    this.render(this.store.getState());
  },
  
  // ----------------------------------------------------------
  // Ouvre la modal Bibliothèque pour importer une image
  // dans le calque actif.
  // ----------------------------------------------------------
  _openImageImportForCurrentLayer() {
    console.log('[comp] _openImageImportForCurrentLayer appelée — case courante :', this.currentCaseId);
    const c = this.store.getCase(this.currentCaseId);
    if (!c) {
      console.warn('[comp] impossible d\'importer une image : aucune case ouverte');
      return;
    }
    // Si la case n'a encore aucun calque, on en crée un d'office.
    if (!c.layers || c.layers.length === 0) {
      this.store.update(() => {
        c.layers = [ this._createLayer(0, 'drawing', 'Calque 1') ];
      });
    }
    // Si aucun calque n'est actif, on prend celui du dessus.
    if (!this.currentLayerId) {
      const top = c.layers.reduce((a, b) => (a.order > b.order ? a : b), c.layers[0]);
      this.currentLayerId = top.id;
    }
    this.selectedObjectId = null;

    // Si l'Album est vide, on redirige directement vers l'Album
    // en mémorisant la case cible.
    const assets = this.store.getState().assets || [];
    if (assets.length === 0) {
      window.__pendingCompImageTargetCaseId = this.currentCaseId;
      const libTab = document.querySelector('.tab-btn[data-space="bibliotheque"]');
      if (libTab) libTab.click();
      return;
    }

    this.openLibraryModal();
  },

  // ----------------------------------------------------------
  // Modal Bibliothèque
  // ----------------------------------------------------------
  openLibraryModal() {
    this.closeLibraryModal();

    const state = this.store.getState();
    const assets = state.assets || [];

    const backdrop = document.createElement('div');
    backdrop.className = 'comp-modal-backdrop';

    if (!assets.length) {
      backdrop.innerHTML = `
        <div class="comp-modal">
          <div class="comp-modal-header">
            <h3>Ajouter une image</h3>
            <button class="comp-modal-close">✕</button>
          </div>
          <div class="comp-modal-body">
            <p class="comp-modal-empty">L'Album est vide.<br>Importez des images dans l'onglet Album.</p>
          </div>
        </div>
      `;
    } else {
      // Groupe par boîtes (même logique que Retouche)
      const boxes = state.boxes || [];
      const autoBox = boxes.find(b => b.type === 'auto');
      const customBoxes = boxes.filter(b => b.type === 'custom');
      const pending = assets.filter(a => !a.boxId);

      const renderBoxCategory = (boxName, items) => `
        <div class="comp-modal-category">
          <h4>${boxName} (${items.length})</h4>
          <div class="comp-modal-grid">
            ${items.map(a => `
              <div class="comp-modal-item" data-asset-id="${a.id}" title="${a.name}">
                <img src="${a.currentSrc}" alt="${a.name}">
              </div>
            `).join('')}
          </div>
        </div>
      `;

      let body = '';

      if (pending.length) {
        body += renderBoxCategory('À classer', pending);
      }
      if (autoBox) {
        const items = assets.filter(a => a.boxId === autoBox.id);
        if (items.length) body += renderBoxCategory(autoBox.name, items);
      }
      for (const box of customBoxes) {
        const items = assets.filter(a => a.boxId === box.id);
        if (items.length) body += renderBoxCategory(box.name, items);
      }

      backdrop.innerHTML = `
        <div class="comp-modal">
          <div class="comp-modal-header">
            <h3>Ajouter une image</h3>
            <button class="comp-modal-close">✕</button>
          </div>
          <div class="comp-modal-body">${body}</div>
        </div>
      `;
    }

    // Fermer
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) this.closeLibraryModal();
    });
    backdrop.querySelector('.comp-modal-close').addEventListener('click', () => {
      this.closeLibraryModal();
    });

    // Clic sur une image → ajout
    backdrop.querySelectorAll('.comp-modal-item').forEach(item => {
      item.addEventListener('click', () => {
        this.addImageObject(item.dataset.assetId);
        this.closeLibraryModal();
      });
    });

    this._escHandler = (e) => {
      if (e.key === 'Escape') this.closeLibraryModal();
    };
    window.addEventListener('keydown', this._escHandler);

    document.body.appendChild(backdrop);
  },

  // ----------------------------------------------------------
  // Ferme la fenêtre de choix d'images (modal Bibliothèque)
  // ----------------------------------------------------------
  closeLibraryModal() {
    document.querySelectorAll('.comp-modal-backdrop').forEach(el => el.remove());
    if (this._escHandler) {
      window.removeEventListener('keydown', this._escHandler);
      this._escHandler = null;
    }
  },

  // ----------------------------------------------------------
  // Ajout d'un objet image dans le calque actif
  // ----------------------------------------------------------
   addImageObject(assetId) {
    const c = this.store.getCase(this.currentCaseId);
    if (!c) return;
        // Mémorise la position de scroll actuelle de la zone de dessin.
    // Après le re-render (qui se produit à la fin de l'ajout), on
    // la restaure pour éviter que la case ne « saute » à l'écran.
    const stageCol = this.container.querySelector('.comp-stage-col');
    const scrollBefore = stageCol
      ? { left: stageCol.scrollLeft, top: stageCol.scrollTop }
      : null;
    const a = this.store.getAsset(assetId);
    if (!a) return;
    const layer = c.layers.find(l => l.id === this.currentLayerId);
    if (!layer) return;

    // (plus d'interdiction : les images vont dans n'importe quel calque)

    // Calcul de la taille : on garde les proportions, largeur max ~ moitié de la case
    const img = new Image();
    img.onload = () => {
      const naturalW = img.naturalWidth || 200;
      const naturalH = img.naturalHeight || 200;
      const maxW = Math.round(c.w * 0.5);
      const ratio = naturalW > maxW ? (maxW / naturalW) : 1;
      const w = Math.round(naturalW * ratio);
      const h = Math.round(naturalH * ratio);
      const x = Math.round((c.w - w) / 2);
      const y = Math.round((c.h - h) / 2);

      const obj = {
        id: crypto.randomUUID(),
        type: 'image',
        assetId: assetId,
        x, y, w, h,
        rotation: 0,
        opacity: 1.0,
        inlineSrc: null,
        crop: null,
        filters: {}
      };
      this._pushHistory();
      this.store.update(() => {
        layer.objects.push(obj);
        c.modified = true;
      }, { silent: true });
      this.selectedObjectId = obj.id;
      this._activateSelectTool();
      this.render(this.store.getState());
    };
    img.onerror = () => {
      // Image cassée, on ajoute avec une taille par défaut
      const obj = {
        id: crypto.randomUUID(),
        type: 'image',
        assetId: assetId,
        x: 20, y: 20, w: 150, h: 150,
        rotation: 0, opacity: 1.0, inlineSrc: null, crop: null, filters: {}
      };
          // Restaure le scroll après le render (le chargement de l'image est
    // asynchrone : on attend que le render ait eu lieu).
    const restoreScroll = () => {
      const sc = this.container.querySelector('.comp-stage-col');
      if (sc && scrollBefore) {
        sc.scrollLeft = scrollBefore.left;
        sc.scrollTop = scrollBefore.top;
      }
    };
    // On tente la restauration après un micro-délai, le temps que
    // le render soit terminé.
    setTimeout(restoreScroll, 50);
      this.store.update(() => {
        layer.objects.push(obj);
        c.modified = true;
      });
      this.selectedObjectId = obj.id;
      this.render(this.store.getState());
    };
    img.src = a.currentSrc;
  },
    // ----------------------------------------------------------
  // Retournement horizontal ou vertical d'un objet
  // ----------------------------------------------------------
  flipObject(objId, direction) {
    const found = this._findObject(objId);
    if (!found) return;
    const { obj, layer } = found;

    const bbox = this._getObjectBBox(obj);
    const cx = bbox.x + bbox.w / 2;
    const cy = bbox.y + bbox.h / 2;

    this.store.update(() => {
      if (obj.type === 'stroke') {
        obj.points = obj.points.map(p => ({
          x: direction === 'h' ? 2 * cx - p.x : p.x,
          y: direction === 'v' ? 2 * cy - p.y : p.y
        }));
      } else if (obj.type === 'shape') {
        if (obj.sculpt?.points && obj.sculpt.points.length >= 3) {
          // Forme sculptée : on retourne les points de sculpture.
          const pts = obj.sculpt.points;
          const minX = Math.min(...pts.map(p => p.x));
          const maxX = Math.max(...pts.map(p => p.x));
          const minY = Math.min(...pts.map(p => p.y));
          const maxY = Math.max(...pts.map(p => p.y));

          if (direction === 'h') {
            // Retourner x : newX = maxX + minX - oldX
            obj.sculpt.points = pts.map(p => ({
              x: (minX + maxX) - p.x,
              y: p.y
            }));
          } else {
            // Retourner y : newY = maxY + minY - oldY
            obj.sculpt.points = pts.map(p => ({
              x: p.x,
              y: (minY + maxY) - p.y
            }));
          }

          // Recalcule x1, x2, y1, y2 pour rester cohérent avec les points
          const newPts = obj.sculpt.points;
          const newMinX = Math.min(...newPts.map(p => p.x));
          const newMaxX = Math.max(...newPts.map(p => p.x));
          const newMinY = Math.min(...newPts.map(p => p.y));
          const newMaxY = Math.max(...newPts.map(p => p.y));

          // Ajuste x1, y1 en conséquence (garde les coordonnées absolues cohérentes)
          obj.x1 = obj.x1 + newMinX;
          obj.y1 = obj.y1 + newMinY;
          obj.x2 = obj.x1 + (newMaxX - newMinX);
          obj.y2 = obj.y1 + (newMaxY - newMinY);

          // Normalise les points pour qu'ils repartent de 0
          obj.sculpt.points = newPts.map(p => ({
            x: p.x - newMinX,
            y: p.y - newMinY
          }));
        } else {
          // Forme non sculptée : comportement classique sur x1/x2/y1/y2
          if (direction === 'h') {
            const ox1 = obj.x1;
            obj.x1 = 2 * cx - obj.x2;
            obj.x2 = 2 * cx - ox1;
          } else {
            const oy1 = obj.y1;
            obj.y1 = 2 * cy - obj.y2;
            obj.y2 = 2 * cy - oy1;
          }
        }
      } else if (obj.type === 'image') {
        // Symbole : on utilise une échelle négative
        obj.flipH = (direction === 'h') ? !obj.flipH : obj.flipH;
        obj.flipV = (direction === 'v') ? !obj.flipV : obj.flipV;
      }
      const c = this.store.getCase(this.currentCaseId);
      if (c) c.modified = true;
    });

    this.render(this.store.getState());
  },
  // ----------------------------------------------------------
  // Déplacer un objet vers le haut / bas dans son calque
  // direction : +1 (vers le haut = après) ou -1 (vers le bas = avant)
  // ----------------------------------------------------------
  moveObject(objId, direction) {
    const found = this._findObject(objId);
    if (!found) return;
    const { obj, layer } = found;

    const idx = layer.objects.findIndex(o => o.id === obj.id);
    if (idx === -1) return;

    // En SVG, les derniers éléments sont dessinés au-dessus.
    // "Monter" = aller vers la fin du tableau = +1.
    const swapIdx = idx + direction;
    if (swapIdx < 0 || swapIdx >= layer.objects.length) return;

    this.store.update(() => {
      const tmp = layer.objects[idx];
      layer.objects[idx] = layer.objects[swapIdx];
      layer.objects[swapIdx] = tmp;
      // Le calque a été modifié
      const c = this.store.getCase(this.currentCaseId);
      if (c) c.modified = true;
    });

    this.render(this.store.getState());
  },


  // ----------------------------------------------------------
  // Déplace un objet à une nouvelle position dans son calque
  // (utilisé par le drag & drop)
  // position : 'above' ou 'below' par rapport à targetObjectId
  // ----------------------------------------------------------
  moveObjectToPosition(dragObjectId, targetObjectId, position) {
    if (dragObjectId === targetObjectId) return;

    const c = this.store.getCase(this.currentCaseId);
    if (!c) return;

    // Trouve le calque qui contient l'objet déplacé
    let dragLayer = null;
    let dragObj = null;
    for (const layer of c.layers) {
      const obj = layer.objects.find(o => o.id === dragObjectId);
      if (obj) { dragLayer = layer; dragObj = obj; break; }
    }
    if (!dragLayer || !dragObj) return;

    // Vérifie que l'objet cible est dans le même calque
    const targetObj = dragLayer.objects.find(o => o.id === targetObjectId);
    if (!targetObj) return;

    // Retire l'objet de la liste
    const filtered = dragLayer.objects.filter(o => o.id !== dragObjectId);

    // Trouve l'index du cible dans la liste filtrée
    const targetIndex = filtered.findIndex(o => o.id === targetObjectId);
    if (targetIndex === -1) return;

    // Insère au-dessus ou en-dessous
    // Dans un calque, les objets sont dessinés dans l'ordre du tableau
    // (index 0 = en bas, dernier index = en haut).
    // Pour mettre "au-dessus" du cible : insérer APRÈS (index + 1).
    // Pour mettre "en-dessous" : insérer AVANT (index).
    // L'affichage de la liste est inversé par rapport au tableau :
    // - "above" dans la liste = au-dessus dans la scène = index plus grand dans le tableau
    // - "below" dans la liste = en dessous dans la scène = index plus petit dans le tableau
    if (position === 'above') {
      filtered.splice(targetIndex + 1, 0, dragObj);
    } else {
      filtered.splice(targetIndex, 0, dragObj);
    }

    // Remet la liste complète dans le calque
    this._pushHistory();
    this.store.update(() => {
      dragLayer.objects = filtered;
      c.modified = true;
    });
    this.render(this.store.getState());
  },

  // ----------------------------------------------------------
  // Déplace plusieurs objets vers un calque cible.
  // Utilisé par le drag & drop groupé (Ctrl+clic pour sélectionner
  // plusieurs objets, puis drag de l'un d'eux vers un autre calque).
  //
  // Les objets sont ajoutés à la FIN du calque cible (push), dans
  // l'ordre où ils étaient dans leur calque d'origine.
  // Si un objet vient déjà du calque cible, il y est réinséré en
  // fin de pile (comportement "déplacer dans ce calque").
  // ----------------------------------------------------------
  moveObjectsToLayer(objIds, targetLayerId) {
    const c = this.store.getCase(this.currentCaseId);
    if (!c) return;
    const targetLayer = c.layers.find(l => l.id === targetLayerId);
    if (!targetLayer) return;

    const idSet = new Set(objIds);
    const movedObjects = [];

    // Retirer les objets de tous les calques (y compris le calque cible)
    for (const layer of c.layers) {
      const keep = [];
      for (const o of (layer.objects || [])) {
        if (idSet.has(o.id)) {
          movedObjects.push(o);
        } else {
          keep.push(o);
        }
      }
      layer.objects = keep;
    }

    if (movedObjects.length === 0) return;

    this._pushHistory();
    this.store.update(() => {
      targetLayer.objects.push(...movedObjects);
      c.modified = true;
    });
    // La sélection reste sur les objets déplacés (ils sont maintenant
    // dans le calque cible). On force le calque actif sur la cible
    // pour que l'utilisateur voie immédiatement les objets.
    this.currentLayerId = targetLayerId;
    this._multiSelection = new Set(movedObjects.map(o => o.id));
    this.selectedObjectId = movedObjects.length === 1 ? movedObjects[0].id : null;

    // Ouvre automatiquement le tiroir du calque cible pour que
    // l'utilisateur voie immédiatement les objets qu'il vient d'y
    // déposer. _expandedLayers est un Set : .add() ne fait rien
    // si le calque est déjà ouvert (cas du drag intra-calque).
    this._expandedLayers.add(targetLayerId);

    this.render(this.store.getState());
  },

  // ----------------------------------------------------------
  // Suppression de l'objet sélectionné
  // ----------------------------------------------------------
  deleteSelectedObject() {
    const c = this.store.getCase(this.currentCaseId);
    if (!c || !this.selectedObjectId) return;

    this._pushHistory();
    this.store.update(() => {
      for (const layer of c.layers) {
        const idx = layer.objects.findIndex(o => o.id === this.selectedObjectId);
        if (idx !== -1) {
          layer.objects.splice(idx, 1);
          c.modified = true;
          return;
        }
      }
     });
    this._deselectObject();
  },

  // ----------------------------------------------------------
  // RENDU
  // ----------------------------------------------------------
  render(state) {
    const c = this.currentCaseId ? this.store.getCase(this.currentCaseId) : null;

    if (!c) {
           this.stageEl.innerHTML = `<div class="comp-empty">Aucune case ouverte.<br>Faites Ctrl+clic sur une case dans Planche.</div>`;
      this.layersListEl.innerHTML = '';
      this.propsEl.innerHTML = '';
      if (this.textPropsEl) this.textPropsEl.innerHTML = '';
      return;
    }

    this._renderStage(c);
    this._renderLayers(c);
    this._renderProps(c);
    this._renderActions(c);
  },

  // ----------------------------------------------------------
  // Scène
  // ----------------------------------------------------------
     _renderStage(c) {
    this.stageEl.style.width  = c.w + 'px';
    this.stageEl.style.height = c.h + 'px';

    // Met à jour la taille du wrapper et la position du stage
    // (case + débordement PAD, à l'échelle du zoom courant).
    this._updateWrapperSize(c);

    // Outils toujours actifs (plus de distinction de type de calque)
    const toolsCol = this.container.querySelector('.comp-tools-col');
    if (toolsCol) {
      toolsCol.querySelectorAll('button[data-drawtool]').forEach(b => {
        b.disabled = false;
        b.classList.remove('disabled');
      });
      const hint = toolsCol.querySelector('.comp-tools-hint');
      if (hint) hint.style.display = 'none';
    }
    const bubblesCol = this.container.querySelector('.comp-bubbles-section');
    if (bubblesCol) {
      bubblesCol.querySelectorAll('button[data-bubbletool]').forEach(b => {
        b.disabled = false;
        b.classList.remove('disabled');
      });
    }
    // Curseur adapté à l'outil choisi
    this._updateStageCursor();

    // On garde une seule SVG stable pour éviter de tout recréer
    if (!this.svgEl || !this.stageEl.contains(this.svgEl)) {
      this.stageEl.innerHTML = '';
      const svg = document.createElementNS(SVG_NS, 'svg');
      svg.setAttribute('xmlns', SVG_NS);
      this.stageEl.appendChild(svg);
      this.svgEl = svg;
    }

    const PAD = 200;
    this._svgPad = PAD;
    this.svgEl.setAttribute('viewBox', `${-PAD} ${-PAD} ${c.w + 2 * PAD} ${c.h + 2 * PAD}`);
    this.svgEl.style.left = -PAD + 'px';
    this.svgEl.style.top = -PAD + 'px';
    this.svgEl.style.width = (c.w + 2 * PAD) + 'px';
    this.svgEl.style.height = (c.h + 2 * PAD) + 'px';

    // On efface le contenu
    while (this.svgEl.firstChild) this.svgEl.removeChild(this.svgEl.firstChild);

    // --- Définitions : clip-path pour la forme exacte de la case ---
    const defs = document.createElementNS(SVG_NS, 'defs');
    const clipId = 'comp-clip-' + c.id;
    const clipPath = document.createElementNS(SVG_NS, 'clipPath');
    clipPath.setAttribute('id', clipId);
    clipPath.setAttribute('clipPathUnits', 'userSpaceOnUse');
    const clipShape = document.createElementNS(SVG_NS, 'path');
    clipShape.setAttribute('d', this._buildCasePathD(c));
    clipPath.appendChild(clipShape);
    defs.appendChild(clipPath);
    this.svgEl.appendChild(defs);

    // --- Fond gris en dehors de la case (visible seulement si la case ne remplit pas tout) ---
    const outerBg = document.createElementNS(SVG_NS, 'rect');
    outerBg.setAttribute('x', -PAD);
    outerBg.setAttribute('y', -PAD);
    outerBg.setAttribute('width', c.w + 2 * PAD);
    outerBg.setAttribute('height', c.h + 2 * PAD);
    outerBg.setAttribute('fill', '#e0e0e0');
    outerBg.style.pointerEvents = 'none';
    this.svgEl.appendChild(outerBg);

    // --- Couche "débordement" : rend tous les objets une première fois,
    // non clippés, à opacité réduite. Elle est placée AVANT le fond blanc
    // pour que celui-ci la recouvre à l'intérieur de la case ; à l'extérieur
    // de la case, la partie qui déborde reste visible, mais atténuée.
    const contentOverflow = document.createElementNS(SVG_NS, 'g');
    contentOverflow.setAttribute('class', 'comp-overflow-g');
    contentOverflow.style.pointerEvents = 'none';

    const layersForOverflow = [...c.layers].sort((a, b) => a.order - b.order);
    for (const layer of layersForOverflow) {
      if (layer.visible === false) continue;
      const gLayerOf = document.createElementNS(SVG_NS, 'g');
      gLayerOf.setAttribute('opacity', (layer.opacity ?? 1) * 0.3);
      for (const obj of layer.objects) {
        const gOf = this._buildObjectNode(obj, layer, true);
        gLayerOf.appendChild(gOf);
      }
      contentOverflow.appendChild(gLayerOf);
    }
    this.svgEl.appendChild(contentOverflow);

    // --- Contexte (autres cases) : visible autour de la case courante,
    // mais recouvert par le fond blanc à l'intérieur. ---
    if (this._showContext) {
      const ctxBg = this._renderContextBackground(c);
      if (ctxBg) this.svgEl.appendChild(ctxBg);
    }


    // --- Fond blanc de la case, clippé à sa forme ---
    const bgG = document.createElementNS(SVG_NS, 'g');
    bgG.setAttribute('clip-path', `url(#${clipId})`);
    const bgRect = document.createElementNS(SVG_NS, 'rect');
    bgRect.setAttribute('x', 0);
    bgRect.setAttribute('y', 0);
    bgRect.setAttribute('width', c.w);
    bgRect.setAttribute('height', c.h);
    bgRect.setAttribute('fill', '#ffffff');
    // En mode contexte : fond à 40 % d'opacité pour laisser voir les
    // cases en dessous (zIndex inférieur). Hors mode contexte : 100 %.
    if (this._showContext) {
      bgRect.setAttribute('fill-opacity', '0.4');
    }
    bgG.appendChild(bgRect);
    this.svgEl.appendChild(bgG);

    // --- Couche pour les poignées de sélection (non clippée, toujours visible) ---
    // Créée AVANT les objets pour que _appendSelectionFrame puisse y ajouter les poignées.
    const handlesOverlay = document.createElementNS(SVG_NS, 'g');
    handlesOverlay.setAttribute('class', 'comp-handles-overlay');
    this._handlesOverlay = handlesOverlay;

    // --- Contenu, clippé à la forme de la case ---
    const contentG = document.createElementNS(SVG_NS, 'g');
    contentG.setAttribute('clip-path', `url(#${clipId})`);

    const layers = [...c.layers].sort((a, b) => a.order - b.order);
    for (const layer of layers) {
      if (layer.visible === false) continue;

      const gLayer = document.createElementNS(SVG_NS, 'g');
      gLayer.setAttribute('class', 'comp-layer-g');
      gLayer.dataset.layerId = layer.id;
      gLayer.setAttribute('opacity', layer.opacity ?? 1);

      for (const obj of layer.objects) {
        const g = this._buildObjectNode(obj, layer);
        gLayer.appendChild(g);
      }

      contentG.appendChild(gLayer);
    }
    this.svgEl.appendChild(contentG);

    // Ajoute l'overlay des poignées APRÈS le contenu et après le fond,
    // pour qu'il soit au-dessus de tout (fond gris, fond blanc, contenu,
    // débordement). C'est ce qui garantit que les poignées restent
    // visibles même quand l'objet déborde de la case.
    this.svgEl.appendChild(handlesOverlay);

       // --- Contour de la case (visible, pour bien matérialiser la limite) ---
    const outline = document.createElementNS(SVG_NS, 'path');
    outline.setAttribute('d', this._buildCasePathD(c));
    outline.setAttribute('fill', 'none');
    outline.setAttribute('stroke', '#3b82f6');
    outline.setAttribute('stroke-width', '2');
    outline.setAttribute('stroke-dasharray', '6 4');
    outline.setAttribute('vector-effect', 'non-scaling-stroke');
    outline.style.pointerEvents = 'none';
    this.svgEl.appendChild(outline);
    // Clic sur le fond → désélection
     // Clic sur le fond → dessin ou désélection
      // Clic sur le fond du SVG → dessin ou désélection
     // Clic sur le fond (SVG ou fond blanc) → dessin ou désélection
     if (!this.svgEl._compHandlers) {
      this.svgEl._compHandlers = true;
      this.svgEl.addEventListener('mousedown', (e) => {
              // En mode multi-select : drag sur le fond = rectangle de sélection
        if (this._multiSelectMode) {
          // Si on clique sur un objet, son propre handler va gérer le toggle
          if (e.target.closest('.comp-obj-g')) return;
          if (e.target.closest('.comp-obj-handle')) return;
          if (e.target.closest('.comp-obj-frame')) return;
          e.preventDefault();
          this._startRectSelection(e);
          return;
        }
        // On regarde si le clic vient d'un objet interactif de NOTRE calque
        const objG = e.target.closest('.comp-obj-g');
        let clickedObjOnActiveLayer = false;
        if (objG) {
          const objId = objG.dataset.objectId;
          const found = this._findObject(objId);
          if (found && found.layer && found.layer.id === this.currentLayerId) {
            clickedObjOnActiveLayer = true;
          }
        }

        // Si on a cliqué sur un objet interactif de notre calque, on laisse faire
        if (clickedObjOnActiveLayer) return;
        if (e.target.closest('.comp-obj-handle')) return;
        if (e.target.closest('.comp-obj-frame')) return;

        const c = this.store.getCase(this.currentCaseId);
        if (!c) return;

        // Si un outil de dessin est actif (pas select), on démarre un tracé
        const layer = c.layers.find(l => l.id === this.currentLayerId);
        const drawingToolActive = layer && layer.type === 'drawing'
          && this.drawTool !== 'select';

        if (drawingToolActive) {
          this._startStroke(e);
          return;
        }

         // Sinon : désélection
        if (this.selectedObjectId) {
          this._deselectObject();
        }
      });
    }
    // Survol en mode sculpture : affiche un "+" sur le bord le plus proche
    if (!this.svgEl._sculptHoverHandler) {
      this.svgEl._sculptHoverHandler = true;

      this.svgEl.addEventListener('mousemove', (e) => {
        // On ne fait rien si aucun objet n'est sélectionné ou si la
        // forme sélectionnée n'est pas en mode sculpture.
        if (!this.selectedObjectId) { this._hideAddPointCursor(); return; }
        const found = this._findObject(this.selectedObjectId);
        if (!found) { this._hideAddPointCursor(); return; }
        const obj = found.obj;
        if (obj.type !== 'shape' || !obj.sculpt?.active || !obj.sculpt.points) {
          this._hideAddPointCursor();
          return;
        }
        if (obj.sculpt.points.length < 3) { this._hideAddPointCursor(); return; }

        const { x, y } = this.eventToPageCoords(e);

        // Points absolus de la forme
        const pts = obj.sculpt.points.map(p => ({
          x: obj.x1 + p.x,
          y: obj.y1 + p.y
        }));
        const n = pts.length;

        // Cherche le segment le plus proche
        let best = null;
        for (let i = 0; i < n; i++) {
          const a = pts[i];
          const b = pts[(i + 1) % n];
          const proj = this._projectPointOnSegment({ x, y }, a, b);
          if (!best || proj.dist < best.dist) {
            best = { ...proj, segmentIndex: i };
          }
        }

        if (!best) { this._hideAddPointCursor(); return; }

        // Tolérance : 12 px
        const tolerance = 12;
        if (best.dist > tolerance) {
          this._hideAddPointCursor();
          return;
        }

        // NOUVEAU : ne pas afficher le "+" si le curseur est proche
        // d'un sommet existant (évite le chevauchement des deux curseurs).
        // Seuil : 10 px (rayon du rond de sommet + marge).
        const VERTEX_MARGIN = 10;
        const nearVertex = pts.some(pt =>
          Math.hypot(pt.x - x, pt.y - y) < VERTEX_MARGIN
        );
        if (nearVertex) {
          this._hideAddPointCursor();
          return;
        }

        this._showAddPointCursor(best.x, best.y, best.segmentIndex, best.t);
      });

      // Clic sur le "+" → insère un sommet
      this.svgEl.addEventListener('mousedown', (e) => {
        const cursorGroup = e.target.closest('.comp-add-point-cursor-group');
        if (!cursorGroup) return;
        if (!this.selectedObjectId) return;
        const found = this._findObject(this.selectedObjectId);
        if (!found) return;
        const obj = found.obj;
        if (obj.type !== 'shape' || !obj.sculpt?.active) return;

        e.stopPropagation();
        e.preventDefault();

        const idx = +cursorGroup.dataset.segmentIndex;
        const x = +cursorGroup.dataset.x;
        const y = +cursorGroup.dataset.y;
        this._insertSculptVertex(obj, idx, x, y);
        this._hideAddPointCursor();
      });

      // Quitter le SVG → cache le curseur "+"
      this.svgEl.addEventListener('mouseleave', () => {
        this._hideAddPointCursor();
      });
    }
       
    // Survol en mode gomme : on met en évidence l'objet sous le curseur
    if (!this.svgEl._hoverHandler) {
      this.svgEl._hoverHandler = true;
      this.svgEl.addEventListener('mousemove', (e) => {
        if (this.drawTool !== 'eraser') {
          // Retire la mise en évidence si elle existe
          if (this._hoveredObjectId) {
            this._hoveredObjectId = null;
            this._applyHoverHighlight(null);
          }
          return;
        }
        const c = this.store.getCase(this.currentCaseId);
        if (!c) return;
        const layer = c.layers.find(l => l.id === this.currentLayerId);
        if (!layer || layer.type !== 'drawing') return;

        const rect = this.svgEl.getBoundingClientRect();
        const pt = {
          x: (e.clientX - rect.left) * (c.w / rect.width),
          y: (e.clientY - rect.top)  * (c.h / rect.height)
        };
        const obj = this._findObjectAt(pt, c, layer);
        const newId = obj ? obj.id : null;
        if (newId !== this._hoveredObjectId) {
          this._hoveredObjectId = newId;
          this._applyHoverHighlight(newId);
        }
      });
    }

    // Clic sur le fond de la colonne (hors case) → désélection
    const stageCol = this.container.querySelector('.comp-stage-col');
    if (stageCol && !stageCol._compHandlers) {
      stageCol._compHandlers = true;
       stageCol.addEventListener('mousedown', (e) => {
        // Si on a cliqué sur la scène ou un objet, on laisse faire les autres handlers
        if (e.target.closest('.comp-stage')) return;
        if (!this.selectedObjectId) return;
        this._deselectObject();
      });
    }
        // --- Mode multi-select : surbrillance des objets sélectionnés ---
    if (this._multiSelectMode) {
      this.svgEl.querySelectorAll('.comp-obj-g').forEach(g => {
        const id = g.dataset.objectId;
        g.classList.toggle('multi-selected', this._multiSelection.has(id));
      });
    }
    this._refreshMultiSelectBar();
   },
     // ----------------------------------------------------------
  // Applique le style de trait (simple, double, tirets, pointillés, pinceau)
  // à un <path> de contour de bulle, en fonction de obj.lineStyle et obj.lineWidth.
  // ----------------------------------------------------------
   _applyBubbleStroke(pathEl, obj, defaultColor = '#1e1e2e') {
    const lw = obj.lineWidth ?? 2;
    const style = obj.lineStyle || 'solid';
    const color = obj.strokeColor || defaultColor;

    pathEl.setAttribute('stroke', color);
    pathEl.setAttribute('stroke-linejoin', 'round');
    pathEl.setAttribute('stroke-linecap', 'round');
    pathEl.setAttribute('fill', 'none');

    switch (style) {
      case 'dashed':
        pathEl.setAttribute('stroke-width', lw);
        pathEl.setAttribute('stroke-dasharray', `${8 * lw / 2} ${5 * lw / 2}`);
        break;
      case 'dotted':
        pathEl.setAttribute('stroke-width', lw);
        pathEl.setAttribute('stroke-dasharray', `0.1 ${lw * 2.5}`);
        pathEl.setAttribute('stroke-linecap', 'round');
        break;
      case 'brush':
        pathEl.setAttribute('stroke-width', lw * 1.6);
        pathEl.setAttribute('stroke-dasharray', 'none');
        pathEl.setAttribute('opacity', '0.9');
        break;
      case 'double':
        pathEl.setAttribute('stroke-width', lw);
        pathEl.setAttribute('stroke-dasharray', 'none');
        break;
      case 'solid':
      default:
        pathEl.setAttribute('stroke-width', lw);
        pathEl.setAttribute('stroke-dasharray', 'none');
        break;
    }
  },
   // ----------------------------------------------------------
  // Ajoute le(s) path(s) de contour d'une bulle : trait extérieur + (si double)
  // trait intérieur blanc. Retourne le(s) path(s) ajouté(s).
  // ----------------------------------------------------------
  _appendBubbleStroke(g, d, obj, defaultColor = '#1e1e2e') {
    const style = obj.lineStyle || 'solid';
    const lw = obj.lineWidth ?? 2;

    // Path extérieur (noir)
    const outer = document.createElementNS(SVG_NS, 'path');
    outer.setAttribute('d', d);
    outer.style.pointerEvents = 'none';
    this._applyBubbleStroke(outer, obj, defaultColor);
    g.appendChild(outer);

    // Si style = 'double', on ajoute un path intérieur blanc
    if (style === 'double') {
      const inner = document.createElementNS(SVG_NS, 'path');
      inner.setAttribute('d', d);
      inner.setAttribute('stroke', '#ffffff');
      inner.setAttribute('stroke-width', Math.max(1, lw * 0.5));
      inner.setAttribute('fill', 'none');
      inner.setAttribute('stroke-linejoin', 'round');
      inner.setAttribute('stroke-linecap', 'round');
      inner.style.pointerEvents = 'none';
      g.appendChild(inner);
    }

    return outer;
  }, 
  // ----------------------------------------------------------
  // Calcule les points de la queue d'une bulle
  // (q1, q2, tip) en tenant compte du rayon d'arrondi.
  // ----------------------------------------------------------
  _computeBubbleTailData(obj) {
    if (!obj.tail) return { q1: null, q2: null, tip: null };
    // Si la bulle a des points sculptés, on les utilise comme contour
    // de référence pour le calcul de la queue.
    if (obj.sculpt?.points && obj.sculpt.points.length >= 3 && obj.shape !== 'thought') {
      const cx2 = obj.w / 2, cy2 = obj.h / 2;
      const tailX2 = obj.tail.x - obj.x;
      const tailY2 = obj.tail.y - obj.y;
      const angle2 = Math.atan2(tailY2 - cy2, tailX2 - cx2);
      const spread2 = 0.16;
      const tip2 = { x: tailX2, y: tailY2 };
      const poly = obj.sculpt.points;
      const off1 = obj.tail.q1Offset || 0;
      const off2 = obj.tail.q2Offset || 0;
      const a1 = angle2 - spread2 + off1;
      const a2 = angle2 + spread2 + off2;

      const rayHit = (a) => {
        const ux = Math.cos(a);
        const uy = Math.sin(a);
        let bestT = 0;
        let bestPt = null;
        for (let i = 0; i < poly.length; i++) {
          const p1 = poly[i];
          const p2 = poly[(i + 1) % poly.length];
          const ex = p2.x - p1.x;
          const ey = p2.y - p1.y;
          const denom = ux * ey - uy * ex;
          if (Math.abs(denom) < 1e-9) continue;
          const t = ((p1.x - cx2) * ey - (p1.y - cy2) * ex) / denom;
          const u = ((p1.x - cx2) * uy - (p1.y - cy2) * ux) / denom;
          if (t > 0 && u >= 0 && u <= 1 && t > bestT) {
            bestT = t;
            bestPt = { x: cx2 + ux * t, y: cy2 + uy * t };
          }
        }
        return bestPt;
      };

      const q1 = rayHit(a1);
      const q2 = rayHit(a2);
      if (q1 && q2) return { q1, q2, tip: tip2, angle: angle2, a1, a2 };
    }
    const cx = obj.w / 2;
    const cy = obj.h / 2;
    const rx = obj.w / 2;
    const ry = obj.h / 2;
    const tailX = obj.tail.x - obj.x;
    const tailY = obj.tail.y - obj.y;
    const dx = tailX - cx;
    const dy = tailY - cy;
    const angle = Math.atan2(dy, dx);
    const spread = 0.16;
    const tip = { x: tailX, y: tailY };

    if (obj.shape === 'rect') {
      // Base de la queue : deux points sur le rectangle NON arrondi,
      // symétriques autour de la direction du tip.
      const baseWidth = Math.min(obj.w, obj.h) * spread;
      const anchorAngle = Math.atan2(dy, dx);
      const rAvg = Math.hypot(dx, dy) || 1;
      const dAng = (baseWidth / 2) / rAvg;

      const projectOnRect = (ang) => {
        const cosA = Math.cos(ang);
        const sinA = Math.sin(ang);
        let t;
        if (Math.abs(cosA) * obj.h >= Math.abs(sinA) * obj.w) {
          t = (cosA > 0 ? (obj.w - cx) : (0 - cx)) / (cosA || 1e-6);
        } else {
          t = (sinA > 0 ? (obj.h - cy) : (0 - cy)) / (sinA || 1e-6);
        }
        return {
          x: Math.max(0, Math.min(obj.w, cx + cosA * t)),
          y: Math.max(0, Math.min(obj.h, cy + sinA * t))
        };
      };

      // Projette un point du rectangle "droit" sur le contour arrondi
      // si nécessaire (c.-à-d. s'il tombe dans la zone d'un coin).
      const rMax = Math.min(obj.w, obj.h) * 0.45;
      const rad = Math.max(0, Math.min(obj.radius || 0, rMax));

      const projectOntoRounded = (p) => {
        if (rad <= 0) return p;
        const nearLeft  = p.x < rad;
        const nearRight = p.x > obj.w - rad;
        const nearTop   = p.y < rad;
        const nearBot   = p.y > obj.h - rad;

        const projectOnCorner = (cxc, cyc) => {
          const vx = p.x - cxc, vy = p.y - cyc;
          const dist = Math.hypot(vx, vy) || 1;
          return {
            x: cxc + (vx / dist) * rad,
            y: cyc + (vy / dist) * rad
          };
        };

        if (nearTop && nearLeft)          return projectOnCorner(rad, rad);
        if (nearTop && nearRight)         return projectOnCorner(obj.w - rad, rad);
        if (nearBot && nearRight)         return projectOnCorner(obj.w - rad, obj.h - rad);
        if (nearBot && nearLeft)          return projectOnCorner(rad, obj.h - rad);
        return p;
      };

      const off1 = obj.tail?.q1Offset || 0;
      const off2 = obj.tail?.q2Offset || 0;
      const q1 = projectOntoRounded(projectOnRect(anchorAngle - dAng + off1));
      const q2 = projectOntoRounded(projectOnRect(anchorAngle + dAng + off2));
      return { q1, q2, tip, angle };
          } else if (obj.shape === 'star') {
      // Bulle étoilée : on traite le contour comme un polygone.
      const N = Math.max(4, Math.min(20, obj.starCount || 10));
      const depth = Math.max(0.2, Math.min(0.8, obj.starDepth ?? 0.5));
      const jitter = Math.max(0, Math.min(0.5, obj.starJitter ?? 0.3));

      const seedStr = String(obj.id || 'star');
      let seed = 0;
      for (let k = 0; k < seedStr.length; k++) {
        seed = (seed * 31 + seedStr.charCodeAt(k)) >>> 0;
      }
      const rand = () => {
        seed = (seed + 0x6D2B79F5) >>> 0;
        let t = seed;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };

      const stepAngle = (Math.PI * 2) / (N * 2);
      const innerR = 1 - depth;

      const poly = [];
      for (let i = 0; i < N * 2; i++) {
        const isTip = (i % 2 === 0);
        const anglePt = i * stepAngle - Math.PI / 2;
        let factor;
        if (isTip) {
          factor = 1 + (rand() - 0.5) * 2 * jitter;
        } else {
          factor = innerR;
        }
        poly.push({
          x: cx + Math.cos(anglePt) * rx * factor,
          y: cy + Math.sin(anglePt) * ry * factor
        });
      }

      const off1 = obj.tail?.q1Offset || 0;
      const off2 = obj.tail?.q2Offset || 0;
      const a1 = angle - spread + off1;
      const a2 = angle + spread + off2;

      const rayHit = (a) => {
        const ux = Math.cos(a);
        const uy = Math.sin(a);
        let bestT = 0;
        let bestPt = null;
        for (let i = 0; i < poly.length; i++) {
          const p1 = poly[i];
          const p2 = poly[(i + 1) % poly.length];
          const ex = p2.x - p1.x;
          const ey = p2.y - p1.y;
          const denom = ux * ey - uy * ex;
          if (Math.abs(denom) < 1e-9) continue;
          const t = ((p1.x - cx) * ey - (p1.y - cy) * ex) / denom;
          const u = ((p1.x - cx) * uy - (p1.y - cy) * ux) / denom;
          if (t > 0 && u >= 0 && u <= 1 && t > bestT) {
            bestT = t;
            bestPt = { x: cx + ux * t, y: cy + uy * t };
          }
        }
        return bestPt;
      };

      const q1 = rayHit(a1);
      const q2 = rayHit(a2);
      if (q1 && q2) return { q1, q2, tip, angle, a1, a2 };
      return { q1: null, q2: null, tip, angle };
    } else if (obj.shape === 'free') {
      // Bulle libre : le contour est un polygone défini par freePoints.
      // On calcule q1 et q2 comme l'intersection entre le rayon
      // (centre → tip), décalé de ± spread, et le contour du polygone.

      // Construit le polygone absolu (coordonnées locales au <g>)
      const poly = obj.freePoints.map(p => ({
        x: p.x * obj.w,
        y: p.y * obj.h
      }));
      if (poly.length < 3) return { q1: null, q2: null, tip, angle };

      // Ajoute les offsets (en radians) comme pour l'ovale
      const off1 = obj.tail?.q1Offset || 0;
      const off2 = obj.tail?.q2Offset || 0;
      const a1 = angle - spread + off1;
      const a2 = angle + spread + off2;

      // Renvoie le point d'intersection entre le rayon depuis le centre
      // dans la direction a et le polygone (segment le plus lointain).
      const rayHit = (a) => {
        const ux = Math.cos(a);
        const uy = Math.sin(a);
        let bestT = 0;
        let bestPt = null;
        for (let i = 0; i < poly.length; i++) {
          const p1 = poly[i];
          const p2 = poly[(i + 1) % poly.length];
          const ex = p2.x - p1.x;
          const ey = p2.y - p1.y;
          const denom = ux * ey - uy * ex;
          if (Math.abs(denom) < 1e-9) continue;
          const t = ((p1.x - cx) * ey - (p1.y - cy) * ex) / denom;
          const u = ((p1.x - cx) * uy - (p1.y - cy) * ux) / denom;
          if (t > 0 && u >= 0 && u <= 1 && t > bestT) {
            bestT = t;
            bestPt = { x: cx + ux * t, y: cy + uy * t };
          }
        }
        return bestPt;
      };

      const q1 = rayHit(a1);
      const q2 = rayHit(a2);
      if (!q1 || !q2) return { q1: null, q2: null, tip, angle };
      return { q1, q2, tip, angle, a1, a2 };
    } else {
      // Ovale
      const off1 = obj.tail?.q1Offset || 0;   // radians
      const off2 = obj.tail?.q2Offset || 0;   // radians
      const a1 = angle - spread + off1;
      const a2 = angle + spread + off2;
      const q1Abs = { x: cx + Math.cos(a1) * rx, y: cy + Math.sin(a1) * ry };
      const q2Abs = { x: cx + Math.cos(a2) * rx, y: cy + Math.sin(a2) * ry };
      return { q1: q1Abs, q2: q2Abs, tip, angle, a1, a2 };
    }
  },
    // ----------------------------------------------------------
  // Construit le "d" de la silhouette complète d'une bulle ovale
  // (la branche rect passe par _buildRectBubbleWithTail).
  // ----------------------------------------------------------
  _buildBubbleSilhouettePath(obj, q1, q2, tip) {
    const cx = obj.w / 2;
    const cy = obj.h / 2;
    const rx = obj.w / 2;
    const ry = obj.h / 2;
    const dx = tip.x - cx;
    const dy = tip.y - cy;
    const angle = Math.atan2(dy, dx);
    const a1 = angle - 0.16;
    const a2 = angle + 0.16;
    const normAngle = (a) => {
      while (a < 0) a += Math.PI * 2;
      while (a >= Math.PI * 2) a -= Math.PI * 2;
      return a;
    };
    const A1 = normAngle(a1);
    const A2 = normAngle(a2);
    let deltaCW = A2 - A1; if (deltaCW < 0) deltaCW += Math.PI * 2;
    let deltaCCW = A1 - A2; if (deltaCCW < 0) deltaCCW += Math.PI * 2;
    let sweep, largeArc;
    if (deltaCW > deltaCCW) { sweep = 1; largeArc = deltaCW > Math.PI ? 1 : 0; }
    else { sweep = 0; largeArc = deltaCCW > Math.PI ? 1 : 0; }
    return `M ${q1.x},${q1.y} A ${rx},${ry} 0 ${largeArc} ${sweep} ${q2.x},${q2.y} L ${tip.x},${tip.y} Z`;
  },
  // ----------------------------------------------------------
  // Dessine la silhouette complète d'une bulle rect arrondie avec
  // sa queue, en un seul chemin continu : on parcourt le contour
  // arrondi par discrétisation, on s'arrête à q2, on va au tip,
  // on revient à q1 et on ferme. Aucun croisement, aucune boucle.
  // ----------------------------------------------------------
  _buildRectBubbleWithTail(g, obj, q1, q2, tip, lw) {
    const w = obj.w, h = obj.h;
    const rMax = Math.min(w, h) * 0.45;
    const r = Math.max(0, Math.min(obj.radius || 0, rMax));

    // Construit le path de la silhouette complète d'une bulle rect
    // avec queue, de la même façon que pour l'ovale : un seul chemin
    // fermé qui part de q1, fait le tour du rectangle (avec les coins
    // arrondis) jusqu'à q2, va au tip et revient à q1.
    //
    // La clé : le contour du rectangle arrondi est décrit comme un
    // parcours de points, et on remplace le tronçon entre q1 et q2
    // par la queue. Aucune superposition, aucun triangle parasite.

    // Paramètre le contour d'un rectangle arrondi.
    // On génère N points de discrétisation du contour, dans le sens horaire,
    // en partant du coin haut-droit (angle 0 = droite).
    // Le contour est composé de 8 tronçons :
    //   - 4 côtés droits
    //   - 4 arcs de coin
    // Chaque point a une position paramétrique continue s ∈ [0, 8),
    // où chaque entier correspond à la jonction entre deux tronçons.

    const corners = [
      { cx: w - r, cy: r,     a1: -Math.PI / 2, a2: 0 },             // haut-droit
      { cx: w - r, cy: h - r, a1: 0,            a2: Math.PI / 2 },    // bas-droit
      { cx: r,     cy: h - r, a1: Math.PI / 2,  a2: Math.PI },        // bas-gauche
      { cx: r,     cy: r,     a1: Math.PI,      a2: 3 * Math.PI / 2 },// haut-gauche
    ];

    // Renvoie la position paramétrique s ∈ [0, 8) d'un point p qui se
    // trouve sur le contour. Utilise la même logique de classification
    // que précédemment, mais cette fois uniquement pour trouver s.
    const paramAt = (p) => {
      const eps = 0.01;
      const dRight  = w - p.x;
      const dLeft   = p.x;
      const dBottom = h - p.y;
      const dTop    = p.y;

      // Coin haut-droit : s ∈ [7, 8) (angle -π/2 à 0)
      if (dTop < r + eps && dRight < r + eps) {
        const a = Math.atan2(p.y - r, p.x - (w - r)); // ∈ [-π/2, 0]
        const t = (a - (-Math.PI / 2)) / (Math.PI / 2);
        return 7 + Math.max(0, Math.min(1, t));
      }
      // Coin bas-droit : s ∈ [1, 2) (angle 0 à π/2)
      if (dBottom < r + eps && dRight < r + eps) {
        const a = Math.atan2(p.y - (h - r), p.x - (w - r));
        const t = a / (Math.PI / 2);
        return 1 + Math.max(0, Math.min(1, t));
      }
      // Coin bas-gauche : s ∈ [3, 4)
      if (dBottom < r + eps && dLeft < r + eps) {
        const a = Math.atan2(p.y - (h - r), p.x - r); // ∈ [π/2, π]
        const t = (a - Math.PI / 2) / (Math.PI / 2);
        return 3 + Math.max(0, Math.min(1, t));
      }
      // Coin haut-gauche : s ∈ [5, 6)
      if (dTop < r + eps && dLeft < r + eps) {
        const a = Math.atan2(p.y - r, p.x - r); // ∈ [-π, -π/2] ou [π, 3π/2]
        // Normalise dans [π, 3π/2]
        let an = a;
        if (an < 0) an += 2 * Math.PI;
        const t = (an - Math.PI) / (Math.PI / 2);
        return 5 + Math.max(0, Math.min(1, t));
      }
      // Côté droit : s ∈ [0, 1)
      if (dRight <= dLeft && dRight <= dTop && dRight <= dBottom) {
        const t = (p.y - r) / (h - 2 * r);
        return 0 + Math.max(0, Math.min(1, t));
      }
      // Côté bas : s ∈ [2, 3)
      if (dBottom <= dTop && dBottom <= dLeft && dBottom <= dRight) {
        const t = (w - r - p.x) / (w - 2 * r);
        return 2 + Math.max(0, Math.min(1, t));
      }
      // Côté gauche : s ∈ [4, 5)
      if (dLeft <= dRight && dLeft <= dTop && dLeft <= dBottom) {
        const t = (h - r - p.y) / (h - 2 * r);
        return 4 + Math.max(0, Math.min(1, t));
      }
      // Côté haut : s ∈ [6, 7)
      const t = (p.x - r) / (w - 2 * r);
      return 6 + Math.max(0, Math.min(1, t));
    };

    // Renvoie les coordonnées d'un point du contour pour un paramètre s ∈ [0, 8).
    const pointAt = (s) => {
      s = ((s % 8) + 8) % 8;
      const seg = Math.floor(s);
      const t = s - seg;

      switch (seg) {
        case 0: { // côté droit, de (w, r) à (w, h-r)
          return { x: w, y: r + (h - 2 * r) * t };
        }
        case 1: { // coin bas-droit, de (w, h-r) à (w-r, h)
          const a = (Math.PI / 2) * t;
          return { x: w - r + r * Math.cos(a), y: h - r + r * Math.sin(a) };
        }
        case 2: { // côté bas, de (w-r, h) à (r, h)
          return { x: w - r - (w - 2 * r) * t, y: h };
        }
        case 3: { // coin bas-gauche, de (r, h) à (0, h-r)
          const a = Math.PI / 2 + (Math.PI / 2) * t;
          return { x: r + r * Math.cos(a), y: h - r + r * Math.sin(a) };
        }
        case 4: { // côté gauche, de (0, h-r) à (0, r)
          return { x: 0, y: h - r - (h - 2 * r) * t };
        }
        case 5: { // coin haut-gauche, de (0, r) à (r, 0)
          const a = Math.PI + (Math.PI / 2) * t;
          return { x: r + r * Math.cos(a), y: r + r * Math.sin(a) };
        }
        case 6: { // côté haut, de (r, 0) à (w-r, 0)
          return { x: r + (w - 2 * r) * t, y: 0 };
        }
        case 7: { // coin haut-droit, de (w-r, 0) à (w, r)
          const a = -Math.PI / 2 + (Math.PI / 2) * t;
          return { x: w - r + r * Math.cos(a), y: r + r * Math.sin(a) };
        }
      }
    };

    // Positions paramétriques de q1 et q2
    const s1 = paramAt(q1);
    const s2 = paramAt(q2);

    // On parcourt toujours en sens horaire (s croissant).
    // Le parcours q1 → q2 a deux longueurs possibles :
    //   - direct : de s1 à s2 en croissant (mod 8)
    //   - inverse : de s2 à s1 en croissant (mod 8)
    // On choisit le parcours qui traverse le PLUS de contour (grand tour),
    // car le petit côté est remplacé par la queue.
    const spanDirect  = ((s2 - s1) % 8 + 8) % 8;
    const spanInverse = ((s1 - s2) % 8 + 8) % 8;

    let startS, endS, startPt, endPt;
    if (spanDirect >= spanInverse) {
      startS = s1; endS = s2; startPt = q1; endPt = q2;
    } else {
      startS = s2; endS = s1; startPt = q2; endPt = q1;
    }

    // Maintenant, on discrétise le contour de startS à endS en pas fins,
    // et on trace un seul path par ces points. Le tip est ajouté à la fin.
    //
    // Nombre de pas : on veut environ 1 point tous les 2 px de contour.
    const perimeter = 2 * (w + h) - (8 - 2 * Math.PI) * r;
    const steps = Math.max(16, Math.ceil(perimeter / 2));

    let span = ((endS - startS) % 8 + 8) % 8;

    // Cas spécial : si startS ≈ endS, c'est que q1 et q2 sont au même endroit
    // (queue dégénérée) — on évite le tour complet, on trace juste le point.
    if (span < 0.001) {
      // Rien à tracer pour le contour, juste le rectangle simple
      // (cas dégénéré : les deux points d'ancrage sont confondus).
      span = 8;
    }

    let d = `M ${startPt.x},${startPt.y}`;
    for (let i = 1; i <= steps; i++) {
      const s = startS + (span * i) / steps;
      const p = pointAt(s);
      d += ` L ${p.x},${p.y}`;
    }
    // On termine par endPt pour être précis
    d += ` L ${endPt.x},${endPt.y}`;
    // Puis le tip
    d += ` L ${tip.x},${tip.y}`;
    // Fermeture
    d += ' Z';

    // Rendu
    const fillPath = document.createElementNS(SVG_NS, 'path');
    fillPath.setAttribute('d', d);
    fillPath.setAttribute('fill', '#ffffff');
    fillPath.setAttribute('stroke', 'none');
    fillPath.style.pointerEvents = 'none';
    g.appendChild(fillPath);

        this._appendBubbleStroke(g, d, obj);
  },
    // ----------------------------------------------------------
  // Construit le contenu HTML du texte d'une bulle.
  // Pour une bulle ovale : utilise deux divs flottants avec
  // shape-outside pour que le texte s'enroule autour de l'ovale.
  // Pour les autres formes : rendu simple (comme avant).
  // ----------------------------------------------------------

  // ----------------------------------------------------------
  // Construction d'un nœud d'objet
  // ----------------------------------------------------------
  _buildObjectNode(obj, layer, renderOnly = false) {
    const g = document.createElementNS(SVG_NS, 'g');
    g.setAttribute('class', 'comp-obj-g');
    g.dataset.objectId = obj.id;
    // Objet caché : on retourne un groupe vide, mais on garde
    // l'identifiant pour que le hit-test et les interactions le trouvent.
    if (obj.visible === false) {
      g.style.display = 'none';
    }

    // Si l'objet n'est pas sur le calque actif OU qu'on est en mode
    // "rendu seul" (couche débordement), il est inaccessible :
    // pas de hitbox, pas de poignées, pas de sommets de sculpture.
    const isOnActiveLayer = !renderOnly && (layer && layer.id === this.currentLayerId);

        // On applique la rotation (et le translate pour les images)
    const rot = obj.rotation || 0;

      if (obj.type === 'image') {
      // Centre de rotation et de flip
      const cx = obj.w / 2;
      const cy = obj.h / 2;
      const sx = obj.flipH ? -1 : 1;
      const sy = obj.flipV ? -1 : 1;
      g.setAttribute('transform',
        `translate(${obj.x} ${obj.y}) translate(${cx} ${cy}) scale(${sx} ${sy}) rotate(${rot}) translate(${-cx} ${-cy})`);
    } else if (obj.type === 'emanata') {
      // L'émanata se comporte comme un texte : translate + rotation
      const cx = obj.w / 2;
      const cy = obj.h / 2;
      g.setAttribute('transform',
        `translate(${obj.x} ${obj.y}) translate(${cx} ${cy}) rotate(${rot}) translate(${-cx} ${-cy})`);
    } else {
      // Formes et tracés : rotation autour du centre de leur bbox
      const bbox = this._getObjectBBox(obj);
      const cx = bbox.x + bbox.w / 2;
      const cy = bbox.y + bbox.h / 2;
      if (rot) {
        g.setAttribute('transform', `rotate(${rot} ${cx} ${cy})`);
      }
    }

    if (obj.opacity != null) g.setAttribute('opacity', obj.opacity);

    if (obj.type === 'shape') {
      // Forme sculptée (polygone) ou forme géométrique classique
      let d;
      if (obj.sculpt?.points && obj.sculpt.points.length >= 3) {
        const absPts = obj.sculpt.points.map(p => ({
          x: obj.x1 + p.x,
          y: obj.y1 + p.y
        }));
        d = this._buildSculptedPath(absPts);
      } else {
        d = this._buildShapePath(
          obj.shape,
          { x: obj.x1, y: obj.y1 },
          { x: obj.x2, y: obj.y2 },
          obj.radius || 0,
          obj.arc || null
        );
      }
      const path = document.createElementNS(SVG_NS, 'path');
      path.setAttribute('d', d);
      const isOpenArc = obj.shape === 'ellipse' && obj.arc && typeof obj.arc.startAngle === 'number' && !obj.arc.closeSector;
      path.setAttribute('fill', (isOpenArc || !obj.fill || obj.fill === 'none') ? 'none' : obj.fill);
      path.setAttribute('stroke', obj.color || '#1e1e2e');
      const _lw = obj.width || 3;
      path.setAttribute('stroke-width', _lw);
      path.setAttribute('stroke-linecap', 'round');
      path.setAttribute('stroke-linejoin', 'round');
      // Applique le style de trait (dashed, dotted, double, etc.)
      const _st = obj.lineStyle || 'solid';
      if (_st === 'dashed') {
        path.setAttribute('stroke-dasharray', `${_lw * 2.5} ${_lw * 1.6}`);
      } else if (_st === 'dotted') {
        path.setAttribute('stroke-dasharray', `0.1 ${_lw * 2.5}`);
      } else if (_st === 'double') {
        path.setAttribute('stroke-width', _lw * 1.8);
      } else if (_st === 'brush') {
        path.setAttribute('stroke-width', _lw * 1.6);
        path.setAttribute('opacity', '0.9');
      } else if (_st === 'none') {
        path.setAttribute('stroke', 'none');
      }
      path.style.pointerEvents = 'none';
      if (obj.blur && obj.blur > 0) {
        this._attachBlurFilter(path, obj);
      }
      g.appendChild(path);

           if (isOnActiveLayer) {
        let hit;
        if (obj.shape === 'line') {
          // Pour une ligne, on utilise un rectangle qui couvre
          // toute la bounding box : on peut ainsi cliquer n'importe
          // où à l'intérieur du cadre, pas seulement sur le trait.
          const x = Math.min(obj.x1, obj.x2);
          const y = Math.min(obj.y1, obj.y2);
          const w = Math.abs(obj.x2 - obj.x1);
          const h = Math.abs(obj.y2 - obj.y1);
          hit = document.createElementNS(SVG_NS, 'rect');
          hit.setAttribute('x', x);
          hit.setAttribute('y', y);
          hit.setAttribute('width', Math.max(1, w));
          hit.setAttribute('height', Math.max(1, h));
          hit.setAttribute('fill', 'transparent');
          hit.setAttribute('pointer-events', 'all');
        } else {
          // Pour les formes fermées (rect, ovale, sculptée) :
          // path avec fill transparent.
          hit = document.createElementNS(SVG_NS, 'path');
          hit.setAttribute('d', d);
          hit.setAttribute('fill', 'transparent');
          hit.setAttribute('stroke', 'transparent');
          hit.setAttribute('stroke-width', Math.max(10, (obj.width || 3) + 6));
          hit.setAttribute('pointer-events', 'all');
        }
        hit.style.pointerEvents = 'all';
        hit.addEventListener('mousedown', (e) => {
          e.stopPropagation();
          this.selectObject(obj.id);
          this.startDragObject(e, obj.id);
        });
        g.appendChild(hit);
      }

           if (isOnActiveLayer) this._appendSelectionFrame(g, obj);
      // Les sommets de sculpture ne sont visibles que si la forme
      // est effectivement sélectionnée (pas seulement en mode sculpture).
      if (isOnActiveLayer && obj.id === this.selectedObjectId) {
        this._appendSculptVertices(g, obj);
      }
      return g;
      }

    if (obj.type === 'stroke') {
      const path = document.createElementNS(SVG_NS, 'path');
      let d = this._strokeToPathD(obj.points, obj.smoothness || 0);

      // Si le tracé est fermé, on ajoute un Z pour fermer le path
      if (obj.closed && !d.trim().endsWith('Z')) {
        d += ' Z';
      }

      path.setAttribute('d', d);
      path.setAttribute('fill', (obj.closed && obj.fill && obj.fill !== 'none') ? obj.fill : 'none');
      path.setAttribute('stroke', obj.color || '#1e1e2e');
      const _lw = obj.width || 3;
      path.setAttribute('stroke-width', _lw);
      path.setAttribute('stroke-linecap', 'round');
      path.setAttribute('stroke-linejoin', 'round');

      // Style de trait : mêmes valeurs et mêmes effets visuels que
      // pour les shapes (cf. plus haut dans la branche shape).
      // Rétrocompat : un ancien stroke sans lineStyle tombe sur 'solid'.
      const _st = obj.lineStyle || 'solid';
      if (_st === 'dashed') {
        path.setAttribute('stroke-dasharray', `${_lw * 2.5} ${_lw * 1.6}`);
      } else if (_st === 'dotted') {
        path.setAttribute('stroke-dasharray', `0.1 ${_lw * 2.5}`);
        path.setAttribute('stroke-linecap', 'round');
      } else if (_st === 'double') {
        path.setAttribute('stroke-width', _lw * 1.8);
      } else if (_st === 'brush') {
        path.setAttribute('stroke-width', _lw * 1.6);
        // stroke-opacity (et pas opacity) pour ne pas écraser
        // l'opacité globale portée par le <g> parent.
        path.setAttribute('stroke-opacity', '0.9');
      } else if (_st === 'none') {
        path.setAttribute('stroke', 'none');
      }
      path.style.pointerEvents = 'none';
      g.appendChild(path);

      if (isOnActiveLayer) {
        // Hitbox "surface" : permet de cliquer n'importe où dans la
        // forme englobante du tracé, pas seulement sur le trait (utile
        // pour les tracés fins difficiles à viser).
        if (obj.closed && obj.points && obj.points.length >= 3) {
          // Tracé fermé : surface = polygone réel (fill transparent)
          const surfaceHit = document.createElementNS(SVG_NS, 'path');
          surfaceHit.setAttribute('d', d);
          surfaceHit.setAttribute('fill', 'transparent');
          surfaceHit.setAttribute('stroke', 'none');
          surfaceHit.setAttribute('pointer-events', 'all');
          surfaceHit.style.pointerEvents = 'all';
          surfaceHit.addEventListener('mousedown', (e) => {
            e.stopPropagation();
            this.selectObject(obj.id);
            this.startDragObject(e, obj.id);
          });
          g.appendChild(surfaceHit);
        } else {
          // NOUVEAU : tracé ouvert → rect bbox, comme pour les lignes.
          // On peut cliquer n'importe où dans le cadre englobant.
          const strokeBBox = this._getObjectBBox(obj);
          const surfaceHit = document.createElementNS(SVG_NS, 'rect');
          surfaceHit.setAttribute('class', 'comp-obj-surface-hit');
          surfaceHit.setAttribute('x', strokeBBox.x);
          surfaceHit.setAttribute('y', strokeBBox.y);
          surfaceHit.setAttribute('width', Math.max(1, strokeBBox.w));
          surfaceHit.setAttribute('height', Math.max(1, strokeBBox.h));
          surfaceHit.setAttribute('fill', 'transparent');
          surfaceHit.setAttribute('stroke', 'none');
          surfaceHit.setAttribute('pointer-events', 'all');
          surfaceHit.style.pointerEvents = 'all';
          surfaceHit.addEventListener('mousedown', (e) => {
            e.stopPropagation();
            this.selectObject(obj.id);
            this.startDragObject(e, obj.id);
          });
          g.appendChild(surfaceHit);
        }

        // Hitbox sur le trait (pour les tracés non fermés, et pour
        // les clics précis sur le contour des tracés fermés).
        const hit = document.createElementNS(SVG_NS, 'path');
        hit.setAttribute('d', d);
        hit.setAttribute('fill', 'none');
        hit.setAttribute('stroke', 'transparent');
        hit.setAttribute('stroke-width', Math.max(10, (obj.width || 3) + 6));
        hit.setAttribute('stroke-linecap', 'round');
        hit.style.pointerEvents = 'stroke';
        hit.addEventListener('mousedown', (e) => {
          e.stopPropagation();
          this.selectObject(obj.id);
          this.startDragObject(e, obj.id);
        });
        g.appendChild(hit);
      }

      if (isOnActiveLayer) this._appendSelectionFrame(g, obj);
      return g;
    }
        // ----------------------------------------------------
    // Texte libre (type 'text')
    // ----------------------------------------------------
    if (obj.type === 'text') {
      g.setAttribute('transform',
        `translate(${obj.x} ${obj.y}) translate(${obj.w / 2} ${obj.h / 2}) rotate(${obj.rotation || 0}) translate(${-obj.w / 2} ${-obj.h / 2})`);

      if (obj.opacity != null) g.setAttribute('opacity', obj.opacity);

      // --- Rendu du texte (foreignObject HTML) ---
      const fo = document.createElementNS(SVG_NS, 'foreignObject');
      fo.setAttribute('x', 0);
      fo.setAttribute('y', 0);
      fo.setAttribute('width', obj.w);
      fo.setAttribute('height', obj.h);
      fo.style.pointerEvents = 'none';
      fo.style.overflow = 'visible';

      const div = document.createElement('div');
      div.setAttribute('xmlns', 'http://www.w3.org/1999/xhtml');
      const ts = obj.textStyle || {
        fontFamily: 'system-ui', fontSize: 24, color: '#1e1e2e',
        bold: false, italic: false, underline: false, align: 'center'
      };
      div.style.cssText = `
        width: 100%;
        height: 100%;
        display: flex;
        flex-direction: column;
        justify-content: flex-start;
        align-items: stretch;
        text-align: ${ts.align};
        padding: 10px;
        box-sizing: border-box;
        font-family: ${ts.fontFamily}, sans-serif;
        font-size: ${ts.fontSize}px;
        color: ${ts.color};
        font-weight: ${ts.bold ? '700' : '400'};
        font-style: ${ts.italic ? 'italic' : 'normal'};
        text-decoration: ${ts.underline ? 'underline' : 'none'};
        line-height: ${ts.lineHeight ?? 1.25};
        letter-spacing: ${ts.letterSpacing ?? 0}px;
        white-space: pre-wrap;
        overflow-wrap: anywhere;
        word-break: break-word;
      `;
      // Wrapper interne : garde le contenu en flux inline.
      // (Voir startTextEdit : le parent est en flex column, ce qui
      // casserait les <span> inline en les mettant sur des lignes
      // séparées. Le wrapper interne en display:block évite ça.)
      const contentBlock = document.createElement('div');
      contentBlock.style.cssText = 'width:100%;white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word;';

      const hasContent = (obj.textHtml && obj.textHtml.trim()) || (obj.text && obj.text.trim());
      if (hasContent) {
        if (obj.textHtml && obj.textHtml.trim()) {
          contentBlock.innerHTML = obj.textHtml;
        } else {
          contentBlock.textContent = obj.text;
        }
      } else {
        // Placeholder pour rendre l'objet visible tant qu'il est vide
        contentBlock.textContent = 'Tapez votre texte…';
        contentBlock.style.color = '#b0b0b8';
        contentBlock.style.fontStyle = 'italic';
      }

      div.appendChild(contentBlock);
      fo.appendChild(div);
      g.appendChild(fo);

      // --- Hitbox (sélection / déplacement) ---
      if (isOnActiveLayer) {
        const hit = document.createElementNS(SVG_NS, 'rect');
        hit.setAttribute('class', 'comp-obj-hit');
        hit.setAttribute('x', 0);
        hit.setAttribute('y', 0);
        hit.setAttribute('width', obj.w);
        hit.setAttribute('height', obj.h);
        hit.setAttribute('fill', 'transparent');
        hit.setAttribute('pointer-events', 'all');
        hit.style.pointerEvents = 'all';
        hit.addEventListener('mousedown', (e) => {
          e.stopPropagation();
          this.selectObject(obj.id);
          this.startDragObject(e, obj.id);
        });
        g.appendChild(hit);
      }

      if (isOnActiveLayer) this._appendSelectionFrame(g, obj);
      return g;
    }
    // ----------------------------------------------------
    // Bulle (ovale ou rectangle)
    // ----------------------------------------------------
    if (obj.type === 'bubble') {
      const cx = obj.w / 2;
      const cy = obj.h / 2;
      const rx = obj.w / 2;
      const ry = obj.h / 2;
      const rot = obj.rotation || 0;

      g.setAttribute('transform',
        `translate(${obj.x} ${obj.y}) translate(${cx} ${cy}) rotate(${rot}) translate(${-cx} ${-cy})`);

      // --- Calcul de la queue ---
      const tailData = this._computeBubbleTailData(obj);

      // --- Dessin de la bulle ---
            const lw = obj.lineWidth ?? 2;
      // Cas prioritaire : bulle sculptée → polygone continu (avec ou sans queue)
      if (obj.sculpt?.points && obj.sculpt.points.length >= 3 && obj.shape !== 'thought') {
        let d;
        if (obj.tail && tailData && tailData.q1 && tailData.q2 && tailData.tip) {
          d = this._buildSculptedBubbleWithTail(obj, tailData.q1, tailData.q2, tailData.tip);
        } else {
          d = this._buildBubbleSculptedPath(obj);
        }

        const fillPath = document.createElementNS(SVG_NS, 'path');
        fillPath.setAttribute('d', d);
        fillPath.setAttribute('fill', obj.fillTransparent ? 'none' : (obj.fillColor || '#ffffff'))
        fillPath.setAttribute('stroke', 'none');
        fillPath.style.pointerEvents = 'none';
        g.appendChild(fillPath);

            this._appendBubbleStroke(g, d, obj);
      } else if (obj.shape === 'free') {
        let d;
        if (obj.sculptPoints) {
          // Mode sculpture actif ou déjà sculpté
          d = this._buildBubbleSculptedPath(obj);
        } else if (obj.tail && tailData && tailData.q1 && tailData.q2 && tailData.tip) {
          // Avec queue : silhouette unifiée
          d = this._buildFreeBubbleWithTail(obj, tailData.q1, tailData.q2, tailData.tip);
        } else {
          // Sans queue : contour simple
          d = this._buildFreePath(obj);
        }

        const fillPath = document.createElementNS(SVG_NS, 'path');
        fillPath.setAttribute('d', d);
        fillPath.setAttribute('fill', obj.fillTransparent ? 'none' : (obj.fillColor || '#ffffff'));
        fillPath.setAttribute('stroke', 'none');
        fillPath.style.pointerEvents = 'none';
        g.appendChild(fillPath);

              this._appendBubbleStroke(g, d, obj);
                   } else if (obj.shape === 'star') {
        // Bulle étoilée : on génère le polygone étoilé et on insère la queue
        // au bon endroit dans le parcours (comme pour un polygone quelconque).

        // Récupère le polygone étoilé sous forme de tableau de points
        const N = Math.max(4, Math.min(20, obj.starCount || 10));
        const depth = Math.max(0.2, Math.min(0.8, obj.starDepth ?? 0.5));
        const jitter = Math.max(0, Math.min(0.5, obj.starJitter ?? 0));
        const cx = obj.w / 2;
        const cy = obj.h / 2;
        const rx = obj.w / 2;
        const ry = obj.h / 2;

        // PRNG déterministe (mêmes valeurs que _buildStarPath)
        const seedStr = String(obj.id || 'star');
        let seed = 0;
        for (let k = 0; k < seedStr.length; k++) {
          seed = (seed * 31 + seedStr.charCodeAt(k)) >>> 0;
        }
        const rand = () => {
          seed = (seed + 0x6D2B79F5) >>> 0;
          let t = seed;
          t = Math.imul(t ^ (t >>> 15), t | 1);
          t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
          return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        };

        const stepAngle = (Math.PI * 2) / (N * 2);
        const innerR = 1 - depth;

        const poly = [];
        for (let i = 0; i < N * 2; i++) {
          const isTip = (i % 2 === 0);
          const anglePt = i * stepAngle - Math.PI / 2;
          let factor;
          if (isTip) {
            factor = 1 + (rand() - 0.5) * 2 * jitter;
          } else {
            factor = innerR;
          }
          poly.push({
            x: cx + Math.cos(anglePt) * rx * factor,
            y: cy + Math.sin(anglePt) * ry * factor
          });
        }

        let d = '';

        if (obj.tail && tailData && tailData.q1 && tailData.q2 && tailData.tip) {
          // Avec queue : on parcourt le polygone de q1 à q2 en insérant la queue.

          // Trouve le segment (idx) le plus proche de q1 et q2
          const findSeg = (p) => {
            let best = { idx: 0, t: 0, dist: Infinity };
            for (let i = 0; i < poly.length; i++) {
              const a = poly[i];
              const b = poly[(i + 1) % poly.length];
              const dx = b.x - a.x;
              const dy = b.y - a.y;
              const len2 = dx * dx + dy * dy || 1;
              let tt = ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2;
              tt = Math.max(0, Math.min(1, tt));
              const px = a.x + tt * dx;
              const py = a.y + tt * dy;
              const dist = Math.hypot(p.x - px, p.y - py);
              if (dist < best.dist) best = { idx: i, t: tt, dist };
            }
            return best;
          };

          const s1 = findSeg(tailData.q1);
          const s2 = findSeg(tailData.q2);
          const segCount = poly.length;
          const pos1 = s1.idx + s1.t;
          const pos2 = s2.idx + s2.t;

          const spanDirect = ((pos2 - pos1) % segCount + segCount) % segCount;
          const spanInverse = ((pos1 - pos2) % segCount + segCount) % segCount;

          // On garde le grand tour (le plus long) pour que la queue remplace
          // le petit arc de contour.
          let startPt, endPt, startPos, endPos;
          if (spanDirect >= spanInverse) {
            startPt = tailData.q1; endPt = tailData.q2;
            startPos = pos1; endPos = pos2;
          } else {
            startPt = tailData.q2; endPt = tailData.q1;
            startPos = pos2; endPos = pos1;
          }

          d = `M ${startPt.x},${startPt.y}`;

          const startIdx = Math.floor(startPos);
          const endIdx = Math.floor(endPos);
          const sameSeg = (startIdx === endIdx);

          let i = (startIdx + 1) % segCount;
          let count = 0;
          while (true) {
            const seg = poly[i];
            d += ` L ${seg.x},${seg.y}`;
            if (i === endIdx && !sameSeg) break;
            if (sameSeg && i === startIdx) break;
            i = (i + 1) % segCount;
            count++;
            if (count > segCount + 1) break;
          }

          d += ` L ${endPt.x},${endPt.y}`;
          d += ` L ${tailData.tip.x},${tailData.tip.y}`;
          d += ' Z';
        } else {
          // Sans queue : simple polyligne fermée
          d = `M ${poly[0].x},${poly[0].y}`;
          for (let i = 1; i < poly.length; i++) {
            d += ` L ${poly[i].x},${poly[i].y}`;
          }
          d += ' Z';
        }

        const fillPath = document.createElementNS(SVG_NS, 'path');
        fillPath.setAttribute('d', d);
        fillPath.setAttribute('fill', obj.fillTransparent ? 'none' : (obj.fillColor || '#ffffff'));
        fillPath.setAttribute('stroke', 'none');
        fillPath.style.pointerEvents = 'none';
        g.appendChild(fillPath);

             this._appendBubbleStroke(g, d, obj);
      } else if (obj.shape === 'thought') {
        // 1. Queue : suite de points
        const dots = this._buildThoughtDots(obj);
        for (const dot of dots) {
          const c = document.createElementNS(SVG_NS, 'circle');
          c.setAttribute('cx', dot.x);
          c.setAttribute('cy', dot.y);
          c.setAttribute('r', dot.r);
          c.setAttribute('fill', obj.fillTransparent ? 'none' : (obj.fillColor || '#ffffff'));
          c.setAttribute('stroke', obj.strokeColor || '#1e1e2e');
          c.setAttribute('stroke-width', lw);
          c.style.pointerEvents = 'none';
          g.appendChild(c);
        }

        // 2. Nuage
        const d = this._buildThoughtPath(obj);

        const fillPath = document.createElementNS(SVG_NS, 'path');
        fillPath.setAttribute('d', d);
        fillPath.setAttribute('fill', obj.fillTransparent ? 'none' : (obj.fillColor || '#ffffff'));
        fillPath.setAttribute('stroke', 'none');
        fillPath.style.pointerEvents = 'none';
        g.appendChild(fillPath);

            this._appendBubbleStroke(g, d, obj);
       } else if (obj.tail && tailData && tailData.q1 && tailData.q2 && tailData.tip) {
        if (obj.shape === 'rect') {
          // Méthode BD : rect complet + triangle queue par-dessus
          this._buildRectBubbleWithTail(
            g, obj,
            tailData.q1, tailData.q2, tailData.tip,
            lw
          );
        } else {
          // Ovale : silhouette unifiée (comme avant)
          const d = this._buildBubbleSilhouettePath(obj, tailData.q1, tailData.q2, tailData.tip);

          const fillPath = document.createElementNS(SVG_NS, 'path');
          fillPath.setAttribute('d', d);
        fillPath.setAttribute('fill', obj.fillTransparent ? 'none' : (obj.fillColor || '#ffffff'));
          fillPath.setAttribute('stroke', 'none');
          fillPath.style.pointerEvents = 'none';
          g.appendChild(fillPath);

                 this._appendBubbleStroke(g, d, obj);
        }
      } else {
        // Pas de queue : forme simple
        if (obj.shape === 'rect') {
          const r = Math.max(0, Math.min(obj.radius || 0, Math.min(obj.w, obj.h) * 0.45));
          const d = this._buildShapePath('rect', { x: 0, y: 0 }, { x: obj.w, y: obj.h }, r);
          const fillPath = document.createElementNS(SVG_NS, 'path');
          fillPath.setAttribute('d', d);
          fillPath.setAttribute('fill', obj.fillTransparent ? 'none' : (obj.fillColor || '#ffffff'));
          fillPath.setAttribute('stroke', 'none');
          fillPath.style.pointerEvents = 'none';
          g.appendChild(fillPath);
          this._appendBubbleStroke(g, d, obj);
              } else {
          const d = this._buildShapePath('ellipse', { x: 0, y: 0 }, { x: obj.w, y: obj.h }, 0, null);
          const fillPath = document.createElementNS(SVG_NS, 'path');
          fillPath.setAttribute('d', d);
          fillPath.setAttribute('fill', obj.fillTransparent ? 'none' : (obj.fillColor || '#ffffff'));
          fillPath.setAttribute('stroke', 'none');
          fillPath.style.pointerEvents = 'none';
          g.appendChild(fillPath);
          this._appendBubbleStroke(g, d, obj);
        }
      }

      // --- Hitbox ---
      if (isOnActiveLayer) {
        const hit = document.createElementNS(SVG_NS, 'rect');
        hit.setAttribute('x', 0);
        hit.setAttribute('y', 0);
        hit.setAttribute('width', obj.w);
        hit.setAttribute('height', obj.h);
        hit.setAttribute('fill', 'transparent');
        hit.setAttribute('pointer-events', 'all');
        hit.style.pointerEvents = 'all';
        hit.addEventListener('mousedown', (e) => {
          e.stopPropagation();
          this.selectObject(obj.id);
          this.startDragObject(e, obj.id);
        });
        g.appendChild(hit);
      }

      // --- Texte ---
      const bubbleHasText = (obj.textHtml && obj.textHtml.trim()) || (obj.text && obj.text.trim());
      if (bubbleHasText) {
        const fo = document.createElementNS(SVG_NS, 'foreignObject');
        fo.setAttribute('x', 0);
        fo.setAttribute('y', 0);
        fo.setAttribute('width', obj.w);
        fo.setAttribute('height', obj.h);
        fo.style.pointerEvents = 'none';

        const ts = obj.textStyle || {
          fontFamily: 'system-ui', fontSize: 16, color: '#1e1e2e',
          bold: false, italic: false, underline: false, align: 'center'
        };

        const div = document.createElement('div');
        div.setAttribute('xmlns', 'http://www.w3.org/1999/xhtml');
        div.style.cssText = `
          width: 100%;
          height: 100%;
          display: flex;
          flex-direction: column;
          justify-content: center;
          align-items: stretch;
          text-align: ${ts.align};
          padding: ${Math.round(Math.min(obj.w, obj.h) * 0.18)}px;
          box-sizing: border-box;
          font-family: ${ts.fontFamily}, sans-serif;
          font-size: ${ts.fontSize}px;
          color: ${ts.color};
          font-weight: ${ts.bold ? '700' : '400'};
          font-style: ${ts.italic ? 'italic' : 'normal'};
          text-decoration: ${ts.underline ? 'underline' : 'none'};
          line-height: ${ts.lineHeight ?? 1.25};
          letter-spacing: ${ts.letterSpacing ?? 0}px;
          white-space: pre-wrap;
          overflow-wrap: anywhere;
          word-break: break-word;
          overflow: hidden;
          pointer-events: none;
        `;
        if (obj.textHtml && obj.textHtml.trim()) {
          div.innerHTML = obj.textHtml;
        } else {
          div.textContent = obj.text;
        }
        fo.appendChild(div);
        g.appendChild(fo);
      }
      if (isOnActiveLayer) this._appendSelectionFrame(g, obj);
      return g;
    }

    // ----------------------------------------------------
    // Émanata (symbole BD : goutte, éclair, etc.)
    // ----------------------------------------------------
    if (obj.type === 'emanata') {
      const def = EMANATAS.find(e => e.id === obj.emanataId);
      if (!def) return g;

      // Parse le viewBox pour calculer l'échelle
      const vb = def.viewBox.split(/\s+/).map(Number);
      const vbX = vb[0] || 0;
      const vbY = vb[1] || 0;
      const vbW = vb[2] || 100;
      const vbH = vb[3] || 100;
      const sx = obj.w / vbW;
      const sy = obj.h / vbH;

      // Groupe interne : positionne et met à l'échelle le tracé SVG
      const gEmanata = document.createElementNS(SVG_NS, 'g');
      gEmanata.setAttribute('transform',
        `translate(${-vbX * sx} ${-vbY * sy}) scale(${sx} ${sy})`);

      // 1. Intérieur (couleur de fond) — sauf si fond transparent
      if (!obj.fillTransparent) {
        const innerPath = document.createElementNS(SVG_NS, 'path');
        innerPath.setAttribute('d', def.inner);
        innerPath.setAttribute('fill', obj.fillColor || '#87d6cd');
        innerPath.setAttribute('stroke', 'none');
        gEmanata.appendChild(innerPath);
      }

      // 2. Contour (couleur de trait)
      const outerPath = document.createElementNS(SVG_NS, 'path');
      outerPath.setAttribute('d', def.outer);
      outerPath.setAttribute('fill', 'none');
      outerPath.setAttribute('stroke', obj.strokeColor || '#414547');
      outerPath.setAttribute('stroke-width', obj.lineWidth || 2);
      outerPath.setAttribute('stroke-linejoin', 'round');
      outerPath.setAttribute('stroke-linecap', 'round');
      outerPath.setAttribute('vector-effect', 'non-scaling-stroke');
      gEmanata.appendChild(outerPath);

      g.appendChild(gEmanata);

      // Hitbox (sélection / déplacement)
      if (isOnActiveLayer) {
        const hit = document.createElementNS(SVG_NS, 'rect');
        hit.setAttribute('x', 0);
        hit.setAttribute('y', 0);
        hit.setAttribute('width', obj.w);
        hit.setAttribute('height', obj.h);
        hit.setAttribute('fill', 'transparent');
        hit.setAttribute('pointer-events', 'all');
        hit.style.pointerEvents = 'all';
        hit.addEventListener('mousedown', (e) => {
          e.stopPropagation();
          this.selectObject(obj.id);
          this.startDragObject(e, obj.id);
        });
        g.appendChild(hit);
      }

      if (isOnActiveLayer) this._appendSelectionFrame(g, obj);
      return g;
    }

    if (obj.type === 'image') {
      const a = this.store.getAsset(obj.assetId);
      const href = obj.inlineSrc || (a ? a.currentSrc : '');

          const img = document.createElementNS(SVG_NS, 'image');
      img.setAttribute('class', 'comp-obj-image');
      img.setAttributeNS('http://www.w3.org/1999/xlink', 'href', href);
      img.setAttribute('href', href);
      img.setAttribute('x', 0);
      img.setAttribute('y', 0);
      img.setAttribute('width', obj.w);
      img.setAttribute('height', obj.h);
      img.setAttribute('preserveAspectRatio', obj.stretched ? 'none' : 'xMidYMid meet');

      // Applique les filtres
      const f = obj.filters || {};
      const filterParts = [];
      if (f.brightness != null && f.brightness !== 100) filterParts.push(`brightness(${f.brightness}%)`);
      if (f.contrast != null && f.contrast !== 100)     filterParts.push(`contrast(${f.contrast}%)`);
      if (f.saturate != null && f.saturate !== 100)     filterParts.push(`saturate(${f.saturate}%)`);
      if (f.blur != null && f.blur > 0)                 filterParts.push(`blur(${f.blur}px)`);
      if (f.grayscale) filterParts.push(`grayscale(100%)`);
      if (f.sepia) filterParts.push(`sepia(80%)`);
      if (filterParts.length) img.style.filter = filterParts.join(' ');

         g.appendChild(img);

      if (isOnActiveLayer) {
        const hit = document.createElementNS(SVG_NS, 'rect');
        hit.setAttribute('class', 'comp-obj-hit');
        hit.setAttribute('x', 0);
        hit.setAttribute('y', 0);
        hit.setAttribute('width', obj.w);
        hit.setAttribute('height', obj.h);
        hit.setAttribute('fill', 'transparent');
        hit.setAttribute('pointer-events', 'all');
        hit.addEventListener('mousedown', (e) => {
          e.stopPropagation();
          this.selectObject(obj.id);
          this.startDragObject(e, obj.id);
        });
        g.appendChild(hit);
      }
    }

    if (isOnActiveLayer) this._appendSelectionFrame(g, obj);

    return g;
  },

  // ----------------------------------------------------------
  // Renvoie la bounding box d'un objet, en coordonnées absolues
  // ----------------------------------------------------------
  _getObjectBBox(obj) {
    if (obj.type === 'emanata') {
      // Le stroke déborde de lineWidth/2 de chaque côté.
      // On élargit la bbox pour englober le trait complètement.
      const lw = obj.lineWidth || 2;
      return {
        x: obj.x - lw / 2,
        y: obj.y - lw / 2,
        w: obj.w + lw,
        h: obj.h + lw
      };
    }
    if (obj.type === 'image' || obj.type === 'bubble' || obj.type === 'text') {
      return { x: obj.x, y: obj.y, w: obj.w, h: obj.h };
    }
    if (obj.type === 'shape') {
      // Cas spécial : ellipse avec arc → bbox de l'arc uniquement
      if (obj.shape === 'ellipse'
          && obj.arc
          && typeof obj.arc.startAngle === 'number'
          && typeof obj.arc.endAngle === 'number') {
        return this._getArcBBox(obj);
      }

      // Forme sculptée → bbox des points de sculpture
      if (obj.sculpt?.points && obj.sculpt.points.length >= 3) {
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (const p of obj.sculpt.points) {
          const absX = obj.x1 + p.x;
          const absY = obj.y1 + p.y;
          if (absX < minX) minX = absX;
          if (absY < minY) minY = absY;
          if (absX > maxX) maxX = absX;
          if (absY > maxY) maxY = absY;
        }
        return {
          x: minX,
          y: minY,
          w: Math.max(1, maxX - minX),
          h: Math.max(1, maxY - minY)
        };
      }

      const x1 = Math.min(obj.x1, obj.x2);
      const y1 = Math.min(obj.y1, obj.y2);
      const x2 = Math.max(obj.x1, obj.x2);
      const y2 = Math.max(obj.y1, obj.y2);
      return { x: x1, y: y1, w: Math.max(1, x2 - x1), h: Math.max(1, y2 - y1) };
    }
    if (obj.type === 'stroke' && obj.points && obj.points.length) {
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const p of obj.points) {
        if (p.x < minX) minX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.x > maxX) maxX = p.x;
        if (p.y > maxY) maxY = p.y;
      }
      return { x: minX, y: minY, w: Math.max(1, maxX - minX), h: Math.max(1, maxY - minY) };
    }
    return { x: 0, y: 0, w: 0, h: 0 };
  },
  // ----------------------------------------------------------
  // Bounding box d'un arc d'ellipse
  // ----------------------------------------------------------
  _getArcBBox(obj) {
    const cx = (obj.x1 + obj.x2) / 2;
    const cy = (obj.y1 + obj.y2) / 2;
    const rx = Math.abs(obj.x2 - obj.x1) / 2;
    const ry = Math.abs(obj.y2 - obj.y1) / 2;

    let startAngle = obj.arc.startAngle;
    let endAngle = obj.arc.endAngle;

    // Normalise : start dans [0, 360), end >= start
    while (startAngle < 0) startAngle += 360;
    while (startAngle >= 360) startAngle -= 360;
    while (endAngle < startAngle) endAngle += 360;

    let delta = endAngle - startAngle;
    // Si arc quasi-complet (>= 359°), c'est une ellipse complète
    if (delta >= 359.999) {
      return {
        x: cx - rx,
        y: cy - ry,
        w: rx * 2,
        h: ry * 2
      };
    }

    // Points extrêmes candidats : les deux extrémités + les angles cardinaux
    // (0°, 90°, 180°, 270°) s'ils tombent dans l'intervalle [start, end]
    const candidates = [startAngle, endAngle];
    const cardinals = [0, 90, 180, 270, 360, 450, 540, 630];
    for (const a of cardinals) {
      let angle = a;
      while (angle < startAngle) angle += 360;
      if (angle <= endAngle) candidates.push(angle);
    }

    // Calcule les coordonnées des candidats sur l'ellipse
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const ang of candidates) {
      const rad = (ang * Math.PI) / 180;
      const px = cx + Math.cos(rad) * rx;
      const py = cy + Math.sin(rad) * ry;
      if (px < minX) minX = px;
      if (py < minY) minY = py;
      if (px > maxX) maxX = px;
      if (py > maxY) maxY = py;
    }

    // Si closeSector, on ajoute le centre (le segment relie extrémités → centre)
    if (obj.arc.closeSector) {
      if (cx < minX) minX = cx;
      if (cy < minY) minY = cy;
      if (cx > maxX) maxX = cx;
      if (cy > maxY) maxY = cy;
    }

    return {
      x: minX,
      y: minY,
      w: Math.max(1, maxX - minX),
      h: Math.max(1, maxY - minY)
    };
  },

  // ----------------------------------------------------------
  // Ajoute un cadre + des poignées autour d'un objet sélectionné
  // ----------------------------------------------------------
   _appendSelectionFrame(g, obj) {
    if (obj.id !== this.selectedObjectId) return;
    const bbox = this._getObjectBBox(obj);

    // Pour les images et les bulles, le <g> est déjà translaté de (obj.x, obj.y).
    // Les coordonnées du cadre doivent donc être RELATIVES au <g>.
    // Pour les formes et tracés, le <g> n'est pas translaté :
    // les coordonnées sont absolues.
    const hasOffset = (obj.type === 'image' || obj.type === 'bubble' || obj.type === 'text' || obj.type === 'emanata');
    const offsetX = hasOffset ? obj.x : 0;
    const offsetY = hasOffset ? obj.y : 0;
    const fx = bbox.x - offsetX;
    const fy = bbox.y - offsetY;

    // Cadre de sélection.
    // - Pour une forme sculptée : on dessine un path qui épouse
    //   exactement le polygone.
    // - Pour les autres objets (image, rect, ovale, tracé) :
    //   on garde un rectangle autour de la bounding box.
    const isSculptedShape = obj.type === 'shape'
      && obj.sculpt?.points
      && obj.sculpt.points.length >= 3;

    // Cas particulier : ellipse avec un arc ouvert → on dessine le cadre
    // en suivant le tracé de l'arc (comme les formes sculptées).
    const isOpenArcForFrame = obj.type === 'shape'
      && obj.shape === 'ellipse'
      && obj.arc
      && typeof obj.arc.startAngle === 'number'
      && !obj.arc.closeSector;

    if (isSculptedShape) {
      const absPts = obj.sculpt.points.map(p => ({
        x: obj.x1 + p.x,
        y: obj.y1 + p.y
      }));
      const d = absPts.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x},${p.y}`).join(' ') + ' Z';

      const frame = document.createElementNS(SVG_NS, 'path');
      frame.setAttribute('class', 'comp-obj-frame');
      frame.setAttribute('d', d);
      frame.setAttribute('fill', 'none');
      frame.setAttribute('stroke', '#3b82f6');
      frame.setAttribute('stroke-width', '1.5');
      frame.setAttribute('stroke-dasharray', '4 3');
      frame.setAttribute('stroke-linejoin', 'round');
      frame.setAttribute('pointer-events', 'none');
      frame.setAttribute('vector-effect', 'non-scaling-stroke');
      g.appendChild(frame);
    } else if (isOpenArcForFrame) {
      // Cadre qui suit le tracé de l'arc
      const d = this._buildShapePath(
        'ellipse',
        { x: obj.x1, y: obj.y1 },
        { x: obj.x2, y: obj.y2 },
        obj.radius || 0,
        obj.arc
      );

      const frame = document.createElementNS(SVG_NS, 'path');
      frame.setAttribute('class', 'comp-obj-frame');
      frame.setAttribute('d', d);
      frame.setAttribute('fill', 'none');
      frame.setAttribute('stroke', '#3b82f6');
      frame.setAttribute('stroke-width', '1.5');
      frame.setAttribute('stroke-dasharray', '4 3');
      frame.setAttribute('stroke-linejoin', 'round');
      frame.setAttribute('pointer-events', 'none');
      frame.setAttribute('vector-effect', 'non-scaling-stroke');
      g.appendChild(frame);
    } else {
      const frame = document.createElementNS(SVG_NS, 'rect');
      frame.setAttribute('class', 'comp-obj-frame');
      frame.setAttribute('x', fx);
      frame.setAttribute('y', fy);
      frame.setAttribute('width', bbox.w);
      frame.setAttribute('height', bbox.h);
      frame.setAttribute('fill', 'none');
      frame.setAttribute('stroke', '#3b82f6');
      frame.setAttribute('stroke-width', '1.5');
      frame.setAttribute('stroke-dasharray', '4 3');
      frame.setAttribute('pointer-events', 'none');
      frame.setAttribute('vector-effect', 'non-scaling-stroke');
      g.appendChild(frame);
    }

    // Poignées aux 4 coins (dans l'overlay non clippé, pour rester visibles)
    // On calcule les positions absolues dans le SVG (pas relatives au <g>)
    const absX = hasOffset ? obj.x : 0;
    const absY = hasOffset ? obj.y : 0;

    const handles = [
      { pos: 'nw', x: absX + fx,            y: absY + fy },
      { pos: 'ne', x: absX + fx + bbox.w,   y: absY + fy },
      { pos: 'sw', x: absX + fx,            y: absY + fy + bbox.h },
      { pos: 'se', x: absX + fx + bbox.w,   y: absY + fy + bbox.h }
    ];
    // Poignées intermédiaires : uniquement pour les images,
    // pour permettre la déformation non proportionnelle.
    if (obj.type === 'image') {
      handles.push(
        { pos: 'n', x: absX + fx + bbox.w / 2, y: absY + fy,             cursor: 'ns-resize' },
        { pos: 's', x: absX + fx + bbox.w / 2, y: absY + fy + bbox.h,    cursor: 'ns-resize' },
        { pos: 'w', x: absX + fx,              y: absY + fy + bbox.h / 2, cursor: 'ew-resize' },
        { pos: 'e', x: absX + fx + bbox.w,     y: absY + fy + bbox.h / 2, cursor: 'ew-resize' }
      );
    }
    for (const h of handles) {
      const size = 10;
      const rect = document.createElementNS(SVG_NS, 'rect');
      rect.setAttribute('class', 'comp-obj-handle');
      rect.setAttribute('data-handle', h.pos);
      if (h.cursor) rect.style.cursor = h.cursor;
      rect.setAttribute('x', h.x - size / 2);
      rect.setAttribute('y', h.y - size / 2);
      rect.setAttribute('width', size);
      rect.setAttribute('height', size);
      rect.addEventListener('mousedown', (e) => {
        e.stopPropagation();
        e.preventDefault();
        this.startResizeObject(e, obj.id, h.pos);
      });
      // Ajoute dans l'overlay si disponible, sinon dans le groupe (fallback)
      if (this._handlesOverlay) {
        this._handlesOverlay.appendChild(rect);
      } else {
        g.appendChild(rect);
      }
    }

     // --- Poignées spéciales pour les ellipses : ouverture en arc ---
    // On n'affiche les poignées que si la forme est un arc OUVERT
    // ET qu'elle n'est pas sculptée (une forme sculptée est un polygone,
    // pas une ellipse, donc l'arc n'a plus de sens).
    const isSculpted = obj.type === 'shape'
      && obj.sculpt?.points
      && obj.sculpt.points.length >= 3;

    const isOpenArc = !isSculpted
      && obj.type === 'shape'
      && obj.shape === 'ellipse'
      && obj.arc
      && typeof obj.arc.startAngle === 'number'
      && !obj.arc.closeSector;

    // Cas 1 : ellipse fermée (pas d'arc) → on affiche juste la poignée "end"
    //   à 90° pour permettre à l'utilisateur de commencer un arc.
    // Cas 2 : arc ouvert → on affiche start + end.
    // Cas 3 : arc fermé (closeSector) → aucune poignée.
    const showEndHandle = !isSculpted
      && obj.type === 'shape'
      && obj.shape === 'ellipse'
      && !obj.arc?.closeSector;
    const showStartHandle = isOpenArc;

    if (showEndHandle) {
      const cx = (obj.x1 + obj.x2) / 2;
      const cy = (obj.y1 + obj.y2) / 2;
      const rx = Math.abs(obj.x2 - obj.x1) / 2;
      const ry = Math.abs(obj.y2 - obj.y1) / 2;

      const endAngle = obj.arc?.endAngle ?? 90;
      const endRad = (endAngle * Math.PI) / 180;
      const hx = cx + Math.cos(endRad) * rx;
      const hy = cy + Math.sin(endRad) * ry;

      const arcHandle = document.createElementNS(SVG_NS, 'circle');
      arcHandle.setAttribute('class', 'comp-arc-handle');
      arcHandle.setAttribute('cx', hx);
      arcHandle.setAttribute('cy', hy);
      arcHandle.setAttribute('r', 7);
      arcHandle.setAttribute('data-arc-handle', 'end');
      arcHandle.addEventListener('mousedown', (e) => {
        e.stopPropagation();
        e.preventDefault();
        this.startArcHandleDrag(e, obj.id, 'end');
      });
      if (this._handlesOverlay) this._handlesOverlay.appendChild(arcHandle);
      else g.appendChild(arcHandle);
    }

    if (showStartHandle) {
      const cx = (obj.x1 + obj.x2) / 2;
      const cy = (obj.y1 + obj.y2) / 2;
      const rx = Math.abs(obj.x2 - obj.x1) / 2;
      const ry = Math.abs(obj.y2 - obj.y1) / 2;

      const startAngle = obj.arc.startAngle;
      const startRad = (startAngle * Math.PI) / 180;
      const hx = cx + Math.cos(startRad) * rx;
      const hy = cy + Math.sin(startRad) * ry;

      const arcHandle = document.createElementNS(SVG_NS, 'circle');
      arcHandle.setAttribute('class', 'comp-arc-handle comp-arc-handle-start');
      arcHandle.setAttribute('cx', hx);
      arcHandle.setAttribute('cy', hy);
      arcHandle.setAttribute('r', 7);
      arcHandle.setAttribute('data-arc-handle', 'start');
      arcHandle.addEventListener('mousedown', (e) => {
        e.stopPropagation();
        e.preventDefault();
        this.startArcHandleDrag(e, obj.id, 'start');
      });
      if (this._handlesOverlay) this._handlesOverlay.appendChild(arcHandle);
      else g.appendChild(arcHandle);
    }
    // --- Bouton "Sculpter" flottant (coin sup. droit du cadre) ---
    if (obj.type === 'bubble' && obj.shape !== 'thought') {
      const bbox = this._getObjectBBox(obj);
      const bx = obj.x + obj.w + 16;
      const by = obj.y - 16;

      const btnGroup = document.createElementNS(SVG_NS, 'g');
      btnGroup.setAttribute('class', 'comp-bubble-sculpt-btn');
      btnGroup.setAttribute('transform', `translate(${bx} ${by})`);

      const rect = document.createElementNS(SVG_NS, 'rect');
      rect.setAttribute('x', -10);
      rect.setAttribute('y', -10);
      rect.setAttribute('width', 20);
      rect.setAttribute('height', 20);
      rect.setAttribute('rx', 4);
      rect.setAttribute('fill', obj.sculpt?.active ? '#f59e0b' : '#3b82f6');
      rect.setAttribute('stroke', '#ffffff');
      rect.setAttribute('stroke-width', '1.5');
      rect.setAttribute('pointer-events', 'all');
      rect.style.cursor = 'pointer';
      btnGroup.appendChild(rect);

      const txt = document.createElementNS(SVG_NS, 'text');
      txt.setAttribute('x', 0);
      txt.setAttribute('y', 0);
      txt.setAttribute('text-anchor', 'middle');
      txt.setAttribute('dominant-baseline', 'central');
      txt.setAttribute('font-family', 'system-ui, sans-serif');
      txt.setAttribute('font-size', '12');
      txt.setAttribute('font-weight', '700');
      txt.setAttribute('fill', '#ffffff');
      txt.setAttribute('pointer-events', 'none');
      txt.textContent = '✎';
      btnGroup.appendChild(txt);

      btnGroup.addEventListener('mousedown', (e) => {
        e.stopPropagation();
        e.preventDefault();
        const objId = obj.id;
        this.store.update(() => {
          const found = this._findObject(objId);
          if (!found) return;
          const o = found.obj;
          if (!o.sculpt) o.sculpt = { active: false, points: null };
          o.sculpt.active = !o.sculpt.active;
          if (o.sculpt.active && !o.sculpt.points) {
            o.sculpt.points = this._initBubbleSculptPoints(o);
          }
          const cc = this.store.getCase(this.currentCaseId);
          if (cc) cc.modified = true;
        });
        this.render(this.store.getState());
      });

      if (this._handlesOverlay) this._handlesOverlay.appendChild(btnGroup);
      else g.appendChild(btnGroup);
    }
        // --- Bouton "T" pour éditer le texte libre (coin sup. gauche) ---
    if (obj.type === 'text') {
      const bx = obj.x;
      const by = obj.y - 16;

      const btnGroup = document.createElementNS(SVG_NS, 'g');
      btnGroup.setAttribute('class', 'comp-text-edit-btn');
      btnGroup.setAttribute('transform', `translate(${bx} ${by})`);

      const rect = document.createElementNS(SVG_NS, 'rect');
      rect.setAttribute('x', -10);
      rect.setAttribute('y', -10);
      rect.setAttribute('width', 20);
      rect.setAttribute('height', 20);
      rect.setAttribute('rx', 4);
      rect.setAttribute('fill', '#3b82f6');
      rect.setAttribute('stroke', '#ffffff');
      rect.setAttribute('stroke-width', '1.5');
      rect.setAttribute('pointer-events', 'all');
      rect.style.cursor = 'pointer';
      btnGroup.appendChild(rect);

      const txt = document.createElementNS(SVG_NS, 'text');
      txt.setAttribute('x', 0);
      txt.setAttribute('y', 0);
      txt.setAttribute('text-anchor', 'middle');
      txt.setAttribute('dominant-baseline', 'central');
      txt.setAttribute('font-family', 'system-ui, sans-serif');
      txt.setAttribute('font-size', '13');
      txt.setAttribute('font-weight', '700');
      txt.setAttribute('fill', '#ffffff');
      txt.setAttribute('pointer-events', 'none');
      txt.textContent = 'T';
      btnGroup.appendChild(txt);

      btnGroup.addEventListener('mousedown', (e) => {
        e.stopPropagation();
        e.preventDefault();
        this.startTextEdit(obj.id);
      });

      if (this._handlesOverlay) this._handlesOverlay.appendChild(btnGroup);
      else g.appendChild(btnGroup);
    }

    // --- Bouton "T" pour éditer le texte d'une bulle (coin sup. gauche) ---
    if (obj.type === 'bubble') {
      const bbox = this._getObjectBBox(obj);
      const absX = obj.x;
      const absY = obj.y;
      const bx = absX;   // 
      const by = absY - 16;   // 16 px au-dessus

      const btnGroup = document.createElementNS(SVG_NS, 'g');
      btnGroup.setAttribute('class', 'comp-bubble-text-btn');
      btnGroup.setAttribute('transform', `translate(${bx} ${by})`);

      const rect = document.createElementNS(SVG_NS, 'rect');
      rect.setAttribute('x', -10);
      rect.setAttribute('y', -10);
      rect.setAttribute('width', 20);
      rect.setAttribute('height', 20);
      rect.setAttribute('rx', 4);
      rect.setAttribute('fill', '#3b82f6');
      rect.setAttribute('stroke', '#ffffff');
      rect.setAttribute('stroke-width', '1.5');
      rect.setAttribute('pointer-events', 'all');
      rect.style.cursor = 'pointer';
      btnGroup.appendChild(rect);

      const txt = document.createElementNS(SVG_NS, 'text');
      txt.setAttribute('x', 0);
      txt.setAttribute('y', 0);
      txt.setAttribute('text-anchor', 'middle');
      txt.setAttribute('dominant-baseline', 'central');
      txt.setAttribute('font-family', 'system-ui, sans-serif');
      txt.setAttribute('font-size', '13');
      txt.setAttribute('font-weight', '700');
      txt.setAttribute('fill', '#ffffff');
      txt.setAttribute('pointer-events', 'none');
      txt.textContent = 'T';
      btnGroup.appendChild(txt);

      btnGroup.addEventListener('mousedown', (e) => {
        e.stopPropagation();
        e.preventDefault();
        this.startBubbleTextEdit(obj.id);
      });

      if (this._handlesOverlay) this._handlesOverlay.appendChild(btnGroup);
      else g.appendChild(btnGroup);
    }

    // --- Poignée orange de la queue (bulles) ---
    if (obj.type === 'bubble') {
      const bbox = this._getObjectBBox(obj);
      const cx = bbox.x + bbox.w / 2;
      const cy = bbox.y + bbox.h / 2;

      // Position de la poignée : soit sur la queue existante,
      // soit sur le contour par défaut
      let hx, hy;
      if (obj.tail) {
        hx = obj.tail.x;
        hy = obj.tail.y;
      } else {
        // Position par défaut : sur le contour
        if (obj.shape === 'rect') {
          // Pour un rectangle : sur le bord droit, à mi-hauteur
          hx = obj.x + obj.w;
          hy = obj.y + obj.h / 2;
        } else {
          // Pour un ovale : à 45°
          const angle = Math.PI / 4;
          hx = cx + Math.cos(angle) * (bbox.w / 2);
          hy = cy + Math.sin(angle) * (bbox.h / 2);
        }
      }

      const dot = document.createElementNS(SVG_NS, 'circle');
      dot.setAttribute('class', 'comp-bubble-tail-handle');
      dot.setAttribute('cx', hx);
      dot.setAttribute('cy', hy);
      dot.setAttribute('r', 7);
      dot.addEventListener('mousedown', (e) => {
        e.stopPropagation();
        e.preventDefault();
        this.startBubbleTailDrag(e, obj.id);
      });
      if (this._handlesOverlay) this._handlesOverlay.appendChild(dot);
      else g.appendChild(dot);
    }
    // --- Sommets de sculpture (mode actif) ---
    if (obj.type === 'bubble' && obj.sculpt?.points && obj.sculpt.active && obj.shape !== 'thought') {
      const r = 5;
      obj.sculpt.points.forEach((p, i) => {
        const dot = document.createElementNS(SVG_NS, 'circle');
        dot.setAttribute('cx', obj.x + p.x);
        dot.setAttribute('cy', obj.y + p.y);
        dot.setAttribute('r', r);
        dot.setAttribute('fill', '#f59e0b');
        dot.setAttribute('stroke', '#ffffff');
        dot.setAttribute('stroke-width', '1.5');
        dot.style.cursor = 'grab';
        dot.addEventListener('mousedown', (e) => {
          e.stopPropagation();
          e.preventDefault();
          this.startBubbleSculptDragNew(e, obj.id, i);
        });
        dot.addEventListener('contextmenu', (e) => {
          e.preventDefault();
          e.stopPropagation();
          this.removeBubbleSculptVertexNew(obj.id, i);
        });
        if (this._handlesOverlay) this._handlesOverlay.appendChild(dot);
        else g.appendChild(dot);
      });
    }
        // --- Poignées bleues de base de queue (q1, q2) ---
        if (obj.type === 'bubble' && obj.tail && obj.shape !== 'thought') {
      const tailData = this._computeBubbleTailData(obj);
      if (tailData && tailData.q1 && tailData.q2) {
        // q1 et q2 sont en coordonnées locales (repère du <g> de la bulle).
        // Le <g> est translaté de (obj.x, obj.y), donc les poignées doivent
        // être placées à obj.x + q1.x, obj.y + q1.y dans l'overlay.
        const spots = [
          { which: 'q1', x: obj.x + tailData.q1.x, y: obj.y + tailData.q1.y },
          { which: 'q2', x: obj.x + tailData.q2.x, y: obj.y + tailData.q2.y }
        ];
        for (const spot of spots) {
          const dot = document.createElementNS(SVG_NS, 'circle');
          dot.setAttribute('class', 'comp-bubble-tail-base-handle');
          dot.setAttribute('cx', spot.x);
          dot.setAttribute('cy', spot.y);
          dot.setAttribute('r', 6);
          dot.setAttribute('fill', '#3b82f6');
          dot.setAttribute('stroke', '#ffffff');
          dot.setAttribute('stroke-width', '1.5');
          dot.style.cursor = 'grab';
          dot.addEventListener('mousedown', (e) => {
            e.stopPropagation();
            e.preventDefault();
                        this.startBubbleTailBaseDrag(e, obj.id, spot.which);
          });
          if (this._handlesOverlay) this._handlesOverlay.appendChild(dot);
          else g.appendChild(dot);
        }
      }
    }

    // --- Bouton "Dupliquer" (coin haut-gauche du cadre) ---
    {
      const isOffsetType =
        obj.type === 'image' || obj.type === 'bubble' ||
        obj.type === 'text'  || obj.type === 'emanata';

      const cornerX = isOffsetType ? obj.x : bbox.x;
      const cornerY = isOffsetType ? obj.y : bbox.y;
      const bx = cornerX - 24;
      const by = cornerY - 14;

      const btnGroup = document.createElementNS(SVG_NS, 'g');
      btnGroup.setAttribute('class', 'comp-duplicate-btn');
      btnGroup.setAttribute('transform', `translate(${bx} ${by})`);

      const rect = document.createElementNS(SVG_NS, 'rect');
      rect.setAttribute('x', -10);
      rect.setAttribute('y', -10);
      rect.setAttribute('width', 20);
      rect.setAttribute('height', 20);
      rect.setAttribute('rx', 4);
      rect.setAttribute('fill', '#ffffff');
      rect.setAttribute('stroke', '#3b82f6');
      rect.setAttribute('stroke-width', '1.5');
      rect.setAttribute('pointer-events', 'all');
      rect.style.cursor = 'pointer';
      btnGroup.appendChild(rect);

      // Icône : deux carrés superposés (décalés en bas-droite)
      const iconSize = 9;
      const offset = 3;

      const square1 = document.createElementNS(SVG_NS, 'rect');
      square1.setAttribute('x', -iconSize / 2 - offset / 2);
      square1.setAttribute('y', -iconSize / 2 - offset / 2);
      square1.setAttribute('width', iconSize);
      square1.setAttribute('height', iconSize);
      square1.setAttribute('fill', 'none');
      square1.setAttribute('stroke', '#3b82f6');
      square1.setAttribute('stroke-width', '1.5');
      square1.setAttribute('pointer-events', 'none');
      btnGroup.appendChild(square1);

      const square2 = document.createElementNS(SVG_NS, 'rect');
      square2.setAttribute('x', -iconSize / 2 + offset / 2);
      square2.setAttribute('y', -iconSize / 2 + offset / 2);
      square2.setAttribute('width', iconSize);
      square2.setAttribute('height', iconSize);
      square2.setAttribute('fill', '#ffffff');
      square2.setAttribute('stroke', '#3b82f6');
      square2.setAttribute('stroke-width', '1.5');
      square2.setAttribute('pointer-events', 'none');
      btnGroup.appendChild(square2);

      btnGroup.addEventListener('mousedown', (e) => {
        e.stopPropagation();
        e.preventDefault();
        this.duplicateObject(obj.id);
      });

      if (this._handlesOverlay) this._handlesOverlay.appendChild(btnGroup);
      else g.appendChild(btnGroup);
    }
  },
    // ----------------------------------------------------------
  // Convertit les coordonnées souris en coordonnées de la scène (SVG)
  // ----------------------------------------------------------
  eventToPageCoords(e) {
    const rect = this.svgEl.getBoundingClientRect();
    const c = this.store.getCase(this.currentCaseId);
    if (!c) return { x: 0, y: 0 };
    const PAD = this._svgPad || 0;
    const totalW = c.w + 2 * PAD;
    const totalH = c.h + 2 * PAD;
    return {
      x: (e.clientX - rect.left) * (totalW / rect.width)  - PAD,
      y: (e.clientY - rect.top)  * (totalH / rect.height) - PAD
    };
  },

  // ----------------------------------------------------------
  // Ajoute les ronds de sommets sur une forme en mode sculpture
  // ----------------------------------------------------------
  _appendSculptVertices(g, obj) {
    if (!obj.sculpt?.active || !obj.sculpt.points) return;

    const group = document.createElementNS(SVG_NS, 'g');
    group.setAttribute('class', 'comp-vertices-group');

    const r = 5;

    obj.sculpt.points.forEach((p, i) => {
      // Point en coordonnées absolues sur la page
      const cx = obj.x1 + p.x;
      const cy = obj.y1 + p.y;

      const dot = document.createElementNS(SVG_NS, 'circle');
      dot.setAttribute('class', 'comp-vertex');
      dot.setAttribute('cx', cx);
      dot.setAttribute('cy', cy);
      dot.setAttribute('r', r);
      dot.dataset.vertexIndex = i;
      dot.addEventListener('mousedown', (e) => {
        e.stopPropagation();
        e.preventDefault();
        this.startVertexDrag(e, obj.id, i);
      });
      dot.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.removeShapeVertex(obj.id, i);
      });
      group.appendChild(dot);
    });

    g.appendChild(group);
  },
      // ----------------------------------------------------------
  // Drag d'un sommet
  // ----------------------------------------------------------
  startVertexDrag(e, objId, index) {
    const found = this._findObject(objId);
    if (!found) return;
    const obj = found.obj;
    if (!obj.sculpt?.points || !obj.sculpt.points[index]) return;

    const rect = this.svgEl.getBoundingClientRect();
    const c = this.store.getCase(this.currentCaseId);

    const startMouse = this.eventToPageCoords(e);
    const origPt = { ...obj.sculpt.points[index] };

    const onMove = (ev) => {
      const { x, y } = this.eventToPageCoords(ev);
      const dx = x - startMouse.x;
      const dy = y - startMouse.y;
      // Nouveau point en coordonnées relatives
      obj.sculpt.points[index].x = Math.round(origPt.x + dx);
      obj.sculpt.points[index].y = Math.round(origPt.y + dy);

      // Mise à jour directe du path et des sommets
      this._updateShapePathOnly(obj);
      this._refreshVertices(obj);
    };

     const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      this.store.update(() => {}, { silent: true });
      this.selectedObjectId = obj.id;
      this._activateSelectTool();
      this.render(this.store.getState());
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  },
    // ----------------------------------------------------------
  // Met à jour uniquement le path d'une forme sans reconstruire le DOM
  // ----------------------------------------------------------
  _updateShapePathOnly(obj) {
    const g = this.svgEl.querySelector(`.comp-obj-g[data-object-id="${obj.id}"]`);
    if (!g) return;

    // Recalcule le "d"
    let d;
    if (obj.sculpt?.points && obj.sculpt.points.length >= 3) {
      const absPts = obj.sculpt.points.map(p => ({
        x: obj.x1 + p.x,
        y: obj.y1 + p.y
      }));
      d = this._buildSculptedPath(absPts);
    } else {
      d = this._buildShapePath(
        obj.shape,
        { x: obj.x1, y: obj.y1 },
        { x: obj.x2, y: obj.y2 },
        obj.radius || 0,
        obj.arc || null
      );
    }

    // Le premier path (rendu) et la hitbox path (dernier)
    g.querySelectorAll('path').forEach(p => {
      // On distingue le path de rendu (a un stroke) de la hitbox (stroke transparent)
      const s = p.getAttribute('stroke');
      if (s && s !== 'transparent') {
        p.setAttribute('d', d);
      } else {
        p.setAttribute('d', d);
      }
    });
  },

  // ----------------------------------------------------------
  // Repositionne les ronds de sommets sans tout reconstruire
  // ----------------------------------------------------------
  _refreshVertices(obj) {
    const g = this.svgEl.querySelector(`.comp-obj-g[data-object-id="${obj.id}"]`);
    if (!g) return;
    const group = g.querySelector('.comp-vertices-group');
    if (!group) return;
    const dots = group.querySelectorAll('.comp-vertex');
    if (!obj.sculpt?.points) return;

    obj.sculpt.points.forEach((p, i) => {
      if (!dots[i]) return;
      dots[i].setAttribute('cx', obj.x1 + p.x);
      dots[i].setAttribute('cy', obj.y1 + p.y);
    });
  },

  // ----------------------------------------------------------
  // Affiche un curseur "+" sur un segment (mode sculpture)
  // ----------------------------------------------------------
  _showAddPointCursor(x, y, segmentIndex, t) {
    this._hideAddPointCursor();

    const g = document.createElementNS(SVG_NS, 'g');
    g.setAttribute('class', 'comp-add-point-cursor-group');
    g.dataset.segmentIndex = segmentIndex;
    g.dataset.x = x;
    g.dataset.y = y;
    g.dataset.t = t;

    const r = 9;

    const circle = document.createElementNS(SVG_NS, 'circle');
    circle.setAttribute('class', 'comp-add-point-cursor');
    circle.setAttribute('cx', x);
    circle.setAttribute('cy', y);
    circle.setAttribute('r', r);
    g.appendChild(circle);

    const plusSize = 4;
    const l1 = document.createElementNS(SVG_NS, 'line');
    l1.setAttribute('class', 'comp-add-point-plus');
    l1.setAttribute('x1', x - plusSize);
    l1.setAttribute('y1', y);
    l1.setAttribute('x2', x + plusSize);
    l1.setAttribute('y2', y);
    g.appendChild(l1);

    const l2 = document.createElementNS(SVG_NS, 'line');
    l2.setAttribute('class', 'comp-add-point-plus');
    l2.setAttribute('x1', x);
    l2.setAttribute('y1', y - plusSize);
    l2.setAttribute('x2', x);
    l2.setAttribute('y2', y + plusSize);
    g.appendChild(l2);

    // On l'insère sous les sommets pour ne pas les masquer.
    // Le groupe des sommets (.comp-vertices-group) est un enfant de
    // .comp-obj-g, pas de this.svgEl : on doit donc insérer le "+"
    // dans le même parent que les sommets, juste avant eux.
    const verticesGroup = this.svgEl.querySelector('.comp-vertices-group');
    if (verticesGroup && verticesGroup.parentNode) {
      verticesGroup.parentNode.insertBefore(g, verticesGroup);
    } else {
      this.svgEl.appendChild(g);
    }
  },

  _hideAddPointCursor() {
    if (!this.svgEl) return;
    this.svgEl.querySelectorAll('.comp-add-point-cursor-group').forEach(el => el.remove());
  },

  // ----------------------------------------------------------
  // Insère un nouveau sommet entre les indices afterIndex
  // et (afterIndex+1), à la position absolue (absX, absY).
  // ----------------------------------------------------------
  _insertSculptVertex(obj, afterIndex, absX, absY) {
    if (!obj.sculpt?.points) return;

    const pts = obj.sculpt.points;
    const n = pts.length;
    const a = pts[afterIndex];
    const b = pts[(afterIndex + 1) % n];

    // Coordonnées absolues des deux extrémités du segment
    const ax = obj.x1 + a.x, ay = obj.y1 + a.y;
    const bx = obj.x1 + b.x, by = obj.y1 + b.y;

    // Position relative du nouveau point (par rapport à x1, y1)
    const newPt = { x: absX - obj.x1, y: absY - obj.y1 };

    // Sécurité : si le nouveau point est quasi confondu avec un
    // des sommets existants, on n'insère rien (évite les doublons).
    const distA = Math.hypot(newPt.x - a.x, newPt.y - a.y);
    const distB = Math.hypot(newPt.x - b.x, newPt.y - b.y);
    if (distA < 3 || distB < 3) return;

    this.store.update(() => {
      pts.splice(afterIndex + 1, 0, newPt);
      const c = this.store.getCase(this.currentCaseId);
      if (c) c.modified = true;
    });

    this.render(this.store.getState());
  },
    // ----------------------------------------------------------
  // Suppression d'un sommet (clic droit en mode sculpture)
  // ----------------------------------------------------------
  removeShapeVertex(objId, index) {
    const found = this._findObject(objId);
    if (!found) return;
    const { obj } = found;
    if (!obj.sculpt?.points) return;

    // On refuse de descendre en dessous de 3 sommets :
    // un polygone a besoin d'au moins 3 points pour exister.
    if (obj.sculpt.points.length <= 3) {
      return;
    }

    this.store.update(() => {
      obj.sculpt.points.splice(index, 1);
      const c = this.store.getCase(this.currentCaseId);
      if (c) c.modified = true;
    });

    this.render(this.store.getState());
  },
  
  // ----------------------------------------------------------
  // Déplace l'objet sélectionné de (dx, dy) pixels
  // Utilisé par les flèches du clavier
  // ----------------------------------------------------------
  _moveSelectedObjectBy(dx, dy) {
    if (!this.selectedObjectId) return;

    const found = this._findObject(this.selectedObjectId);
    if (!found) return;
    const { obj } = found;

    // Empile l'état AVANT le déplacement (pour l'undo)
    this._pushHistory();

    this.store.update(() => {
      if (obj.type === 'image' || obj.type === 'emanata') {
        obj.x += dx;
        obj.y += dy;
      } else if (obj.type === 'bubble') {
        obj.x += dx;
        obj.y += dy;
        if (obj.tail) {
          obj.tail.x += dx;
          obj.tail.y += dy;
        }
      } else if (obj.type === 'shape') {
        obj.x1 += dx;
        obj.y1 += dy;
        obj.x2 += dx;
        obj.y2 += dy;
      } else if (obj.type === 'stroke') {
        obj.points = obj.points.map(p => ({ x: p.x + dx, y: p.y + dy }));
      }
      const c = this.store.getCase(this.currentCaseId);
      if (c) c.modified = true;
    });

    this.render(this.store.getState());
  },
  
    // ----------------------------------------------------------
  // Active / désactive le mode sélection multiple
  // ----------------------------------------------------------
  _toggleMultiSelectMode() {
    this._multiSelectMode = !this._multiSelectMode;

    if (this._multiSelectMode) {
      // Désactive la sélection simple et le mode sculpture
      this.selectedObjectId = null;
      this._multiSelection.clear();
      this._multiSelectDragging = false;
    } else {
      // Sortie de mode : on vide la sélection
      this._multiSelection.clear();
    }

    // Met à jour le style du bouton
    const btn = this.container.querySelector('[data-action="toggle-multi-select"]');
    if (btn) btn.classList.toggle('active', this._multiSelectMode);

    // Curseur : croix en mode multi-select
    if (this.stageEl) {
      this.stageEl.classList.toggle('multi-select-mode', this._multiSelectMode);
    }

    this.render(this.store.getState());
  },

  // ----------------------------------------------------------
  // Trace un rectangle de sélection multiple (drag sur le fond)
  // ----------------------------------------------------------
  _startRectSelection(e) {
    const startPt = this.eventToPageCoords(e);

    const preview = document.createElementNS(SVG_NS, 'rect');
    preview.setAttribute('fill', 'rgba(59, 130, 246, 0.12)');
    preview.setAttribute('stroke', '#3b82f6');
    preview.setAttribute('stroke-dasharray', '4 3');
    preview.setAttribute('stroke-width', '1');
    preview.style.pointerEvents = 'none';
    this.svgEl.appendChild(preview);

    const onMove = (ev) => {
      const cur = this.eventToPageCoords(ev);
      const x = Math.min(startPt.x, cur.x);
      const y = Math.min(startPt.y, cur.y);
      const w = Math.abs(cur.x - startPt.x);
      const h = Math.abs(cur.y - startPt.y);
      preview.setAttribute('x', x);
      preview.setAttribute('y', y);
      preview.setAttribute('width', w);
      preview.setAttribute('height', h);
    };

    const onUp = (ev) => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      preview.remove();

      const cur = this.eventToPageCoords(ev);
      const rx1 = Math.min(startPt.x, cur.x);
      const ry1 = Math.min(startPt.y, cur.y);
      const rx2 = Math.max(startPt.x, cur.x);
      const ry2 = Math.max(startPt.y, cur.y);

      // Ignore si trop petit (c'était un clic raté sur le fond)
      if ((rx2 - rx1) < 5 || (ry2 - ry1) < 5) return;

      const c = this.store.getCase(this.currentCaseId);
      if (!c) return;
      const layer = c.layers.find(l => l.id === this.currentLayerId);
      if (!layer) return;

      // Ajoute tous les objets du calque actif qui intersectent
      for (const obj of (layer.objects || [])) {
        if (obj.visible === false) continue;
        const bbox = this._getObjectBBox(obj);
        if (bbox.x < rx2 && bbox.x + bbox.w > rx1 &&
            bbox.y < ry2 && bbox.y + bbox.h > ry1) {
          this._multiSelection.add(obj.id);
        }
      }

      this.render(this.store.getState());
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  },

  // ----------------------------------------------------------
  // Déplace tous les objets de la sélection multiple ensemble.
  // Prend en compte le type de chaque objet (shape, stroke,
  // image, bubble, text, emanata).
  // ----------------------------------------------------------
  _startDragMultiSelection(e) {
    const c = this.store.getCase(this.currentCaseId);
    if (!c) return;
    const layer = c.layers.find(l => l.id === this.currentLayerId);
    if (!layer) return;

    const startPt = this.eventToPageCoords(e);

    // Snapshot des positions de départ (par type d'objet)
    const snapshot = new Map();
    for (const objId of this._multiSelection) {
      const obj = (layer.objects || []).find(o => o.id === objId);
      if (!obj) continue;

      if (obj.type === 'shape') {
        snapshot.set(objId, { x1: obj.x1, y1: obj.y1, x2: obj.x2, y2: obj.y2 });
      } else if (obj.type === 'stroke') {
        snapshot.set(objId, { points: obj.points.map(p => ({ x: p.x, y: p.y })) });
      } else {
        // image, bubble, text, emanata
        snapshot.set(objId, {
          x: obj.x,
          y: obj.y,
          tail: obj.tail ? { x: obj.tail.x, y: obj.tail.y } : null
        });
      }
    }

    if (snapshot.size === 0) return;

    this._pushHistory();

    let lastDx = 0, lastDy = 0;

    const onMove = (ev) => {
      const cur = this.eventToPageCoords(ev);
      const dx = cur.x - startPt.x;
      const dy = cur.y - startPt.y;
      lastDx = dx;
      lastDy = dy;

      for (const [objId, snap] of snapshot) {
        const obj = (layer.objects || []).find(o => o.id === objId);
        if (!obj) continue;

        if (obj.type === 'shape') {
          obj.x1 = Math.round(snap.x1 + dx);
          obj.y1 = Math.round(snap.y1 + dy);
          obj.x2 = Math.round(snap.x2 + dx);
          obj.y2 = Math.round(snap.y2 + dy);
        } else if (obj.type === 'stroke') {
          obj.points = snap.points.map(p => ({
            x: Math.round(p.x + dx),
            y: Math.round(p.y + dy)
          }));
        } else {
          obj.x = Math.round(snap.x + dx);
          obj.y = Math.round(snap.y + dy);
          if (obj.tail && snap.tail) {
            obj.tail.x = Math.round(snap.tail.x + dx);
            obj.tail.y = Math.round(snap.tail.y + dy);
          }
        }

        // Mise à jour visuelle ciblée (sans render complet)
        this._quickUpdateDuringDrag(obj);
      }
    };

    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      this.store.update(() => {}, { silent: true });
      this.render(this.store.getState());
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  },

  // ----------------------------------------------------------
  // Duplique tous les objets de la sélection multiple.
  // Les copies sont sélectionnées à la place des originales.
  // ----------------------------------------------------------
  _duplicateMultiSelection() {
    if (this._multiSelection.size === 0) return;
    const c = this.store.getCase(this.currentCaseId);
    if (!c) return;
    const layer = c.layers.find(l => l.id === this.currentLayerId);
    if (!layer) return;

    const OFFSET = 15;
    const newIds = new Set();
    const copies = [];

    for (const objId of this._multiSelection) {
      const obj = (layer.objects || []).find(o => o.id === objId);
      if (!obj) continue;

      const copy = JSON.parse(JSON.stringify(obj));
      copy.id = crypto.randomUUID();
      newIds.add(copy.id);

      if (copy.type === 'shape') {
        copy.x1 += OFFSET;
        copy.y1 += OFFSET;
        copy.x2 += OFFSET;
        copy.y2 += OFFSET;
      } else if (copy.type === 'stroke') {
        copy.points = copy.points.map(p => ({ x: p.x + OFFSET, y: p.y + OFFSET }));
      } else {
        copy.x += OFFSET;
        copy.y += OFFSET;
        if (copy.tail) {
          copy.tail.x += OFFSET;
          copy.tail.y += OFFSET;
        }
      }
      copies.push(copy);
    }

    if (copies.length === 0) return;

    this._pushHistory();
    this.store.update(() => {
      for (const copy of copies) {
        layer.objects.push(copy);
      }
      c.modified = true;
    });

    // La sélection passe sur les copies
    this._multiSelection = newIds;
    this.render(this.store.getState());
  },

  // ----------------------------------------------------------
  // Supprime tous les objets de la sélection multiple.
  // ----------------------------------------------------------
  _deleteMultiSelection() {
    if (this._multiSelection.size === 0) return;
    const c = this.store.getCase(this.currentCaseId);
    if (!c) return;

    this._pushHistory();
    this.store.update(() => {
      for (const layer of c.layers) {
        layer.objects = (layer.objects || []).filter(
          o => !this._multiSelection.has(o.id)
        );
      }
      c.modified = true;
    });

    this._multiSelection.clear();
    this.render(this.store.getState());
  },


  // ----------------------------------------------------------
  // Barre flottante en bas de la scène : compteur + bouton vider
  // ----------------------------------------------------------
  _refreshMultiSelectBar() {
    const old = this.container.querySelector('.comp-multi-select-bar');
    if (old) old.remove();

    if (!this._multiSelectMode || this._multiSelection.size === 0) return;

    const stageCol = this.container.querySelector('.comp-stage-col');
    if (!stageCol) return;

    const n = this._multiSelection.size;

    const bar = document.createElement('div');
    bar.className = 'comp-multi-select-bar';
    bar.innerHTML = `
      <span class="comp-multi-select-count">${n} objet${n > 1 ? 's' : ''} sélectionné${n > 1 ? 's' : ''}</span>
      <button data-action="multi-duplicate" title="Dupliquer la sélection (décalage de 15 px)">⧉ Dupliquer</button>
      <button data-action="multi-delete" title="Supprimer la sélection" class="danger">🗑 Supprimer</button>
      <button data-action="multi-clear" title="Tout désélectionner et quitter le mode multi-select">✕</button>
    `;

    bar.querySelector('[data-action="multi-duplicate"]').addEventListener('click', () => {
      this._duplicateMultiSelection();
    });
    bar.querySelector('[data-action="multi-delete"]').addEventListener('click', () => {
      this._deleteMultiSelection();
    });
    bar.querySelector('[data-action="multi-clear"]').addEventListener('click', () => {
      // Désactive complètement le mode multi-select
      // (vide la sélection + repasse en mode sélection simple)
      this._toggleMultiSelectMode();
    });

    stageCol.appendChild(bar);
  },
  
   // ----------------------------------------------------------
  // Désélectionne l'objet courant et désactive son mode sculpture
  // ----------------------------------------------------------
  _deselectObject() {
    if (this.selectedObjectId) {
      const found = this._findObject(this.selectedObjectId);
      if (found && found.obj && found.obj.sculpt) {
        found.obj.sculpt.active = false;
      }
    }
    this.selectedObjectId = null;
    this.render(this.store.getState());
  },

  // ----------------------------------------------------------
  // Mesure le contenu d'un texte libre et agrandit sa hauteur
  // (obj.h) si le contenu dépasse la boîte.
  //
  // Pourquoi : le cadre de sélection utilise obj.w × obj.h, mais
  // le <foreignObject> a overflow: visible. Si le texte déborde
  // de obj.h, le cadre reste trop petit. Les causes typiques :
  //  - la police custom n'était pas chargée lors de la mesure au
  //    commit d'édition (mesure faite avec la police de secours)
  //  - le contenu a été modifié hors édition (undo/redo, etc.)
  //  - l'arrondi de la mesure au commit était trop serré
  //
  // On mesure à la sélection (une fois par clic) pour rester
  // performant. Le render qui suit cette méthode utilise le
  // nouveau obj.h → le cadre et la hitbox englobent tout.
  //
  // Retourne true si obj.h a été modifié.
  // ----------------------------------------------------------
  _fitTextBoxHeight(obj) {
    if (!obj || obj.type !== 'text') return false;
    const ts = obj.textStyle || {
      fontFamily: 'system-ui', fontSize: 24, color: '#1e1e2e',
      bold: false, italic: false, underline: false, align: 'center'
    };
    const contentHtml = (obj.textHtml && obj.textHtml.trim())
      ? obj.textHtml
      : (obj.text || '');
    if (!contentHtml.trim()) return false;

    // Div offscreen avec le MÊME style que le rendu dans
    // _buildObjectNode (padding 10px, box-sizing border-box,
    // mêmes lineHeight/letterSpacing pour rester cohérent).
    const measure = document.createElement('div');
    measure.style.cssText = `
      position: fixed;
      left: -99999px;
      top: 0;
      width: ${obj.w}px;
      padding: 10px;
      box-sizing: border-box;
      font-family: ${ts.fontFamily}, sans-serif;
      font-size: ${ts.fontSize}px;
      font-weight: ${ts.bold ? '700' : '400'};
      font-style: ${ts.italic ? 'italic' : 'normal'};
      text-decoration: ${ts.underline ? 'underline' : 'none'};
      line-height: ${ts.lineHeight ?? 1.25};
      letter-spacing: ${ts.letterSpacing ?? 0}px;
      text-align: ${ts.align};
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      word-break: break-word;
    `;
    measure.innerHTML = contentHtml;
    document.body.appendChild(measure);
    const neededH = measure.offsetHeight;
    document.body.removeChild(measure);

    // On garde la même marge de sécurité (+4) que le commit
    // d'édition, pour ne pas osciller entre les deux mesures.
    const minH = 40;
    const targetH = Math.max(minH, Math.ceil(neededH + 4));

    if (Math.abs(targetH - obj.h) > 2) {
      // { silent: true } → marque Persistence comme dirty sans
      // déclencher un render via subscribe. Le render explicite
      // de selectObject s'en chargera juste après.
      this.store.update(() => {
        obj.h = targetH;
        const c = this.store.getCase(this.currentCaseId);
        if (c) c.modified = true;
      }, { silent: true });
      return true;
    }
    return false;
  },


  selectObject(objId) {
    // Vérifie que l'objet appartient bien au calque actif
    const found = this._findObject(objId);
    if (!found || !found.layer || found.layer.id !== this.currentLayerId) {
      return;
    }

    // En mode multi-select : le toggle est géré par startDragObject
    // (pour bien distinguer clic vs drag). On ne fait rien ici.
    if (this._multiSelectMode) {
      return;
    }

    this._hideAddPointCursor();
    this.selectedObjectId = objId;

    // Signale à app.js si l'objet sélectionné est une image
    // (pour faire briller l'onglet Retouche).
    if (found.obj.type === 'image') {
      this.eventBus.emit('image-selected', { assetId: found.obj.assetId });
    } else {
      this.eventBus.emit('image-selected', { assetId: null });
    }

    // Pour un texte libre : ajuster obj.h pour englober tout le
    // contenu. Résout le cas où le cadre de sélection était plus
    // petit que le texte (police custom chargée après la mesure
    // initiale, contenu modifié hors édition, etc.).
    if (found.obj.type === 'text') {
      this._fitTextBoxHeight(found.obj);
    }

    this.render(this.store.getState());
  },

  // ----------------------------------------------------------
  // Construit un <g> contenant les autres cases de la page,
  // positionnées relativement à la case courante (c) et
  // atténuées à 35 % d'opacité. Utilisé en arrière-plan
  // quand _showContext est actif.
  // ----------------------------------------------------------
  _renderContextBackground(c) {
    const page = this.store.getCurrentPage();
    if (!page) return null;

    const SVG_NS = 'http://www.w3.org/2000/svg';
    const g = document.createElementNS(SVG_NS, 'g');
    g.setAttribute('class', 'comp-context-bg');
    g.setAttribute('opacity', '0.35');
    g.style.pointerEvents = 'none';

    // Assure qu'on a un <defs> pour les clipPaths
    let defs = this.svgEl.querySelector('defs');
    if (!defs) {
      defs = document.createElementNS(SVG_NS, 'defs');
      this.svgEl.insertBefore(defs, this.svgEl.firstChild);
    }

    // Autres cases : uniquement celles SOUS la case courante (zIndex inférieur).
    // Les cases au-dessus n'ont pas d'utilité en mode contexte — elles
    // masqueraient la composition au lieu d'aider à s'aligner.
    const currentZ = (typeof c.zIndex === 'number') ? c.zIndex : 0;
    const otherCases = (page.cases || [])
      .filter(oc => oc.id !== c.id)
      .filter(oc => {
        const z = (typeof oc.zIndex === 'number') ? oc.zIndex : 0;
        return z < currentZ;
      })
      .sort((a, b) => {
        const az = (typeof a.zIndex === 'number') ? a.zIndex : 0;
        const bz = (typeof b.zIndex === 'number') ? b.zIndex : 0;
        if (az !== bz) return az - bz;
        return page.cases.indexOf(a) - page.cases.indexOf(b);
      });

    for (const oc of otherCases) {
      const dx = oc.x - c.x;
      const dy = oc.y - c.y;

      const gCase = document.createElementNS(SVG_NS, 'g');
      gCase.setAttribute('transform', `translate(${dx} ${dy})`);

      // --- clipPath pour cette case ---
      const clipId = 'comp-ctx-clip-' + oc.id;
      if (!defs.querySelector('#' + clipId)) {
        const cp = document.createElementNS(SVG_NS, 'clipPath');
        cp.setAttribute('id', clipId);
        cp.setAttribute('clipPathUnits', 'userSpaceOnUse');
        const shape = document.createElementNS(SVG_NS, 'path');
        shape.setAttribute('d', this._buildCasePathD(oc));
        cp.appendChild(shape);
        defs.appendChild(cp);
      }

      // --- Contour (pointillé pour bien distinguer) ---
      const outline = document.createElementNS(SVG_NS, 'path');
      outline.setAttribute('d', this._buildCasePathD(oc));
      outline.setAttribute('fill', 'none');
      outline.setAttribute('stroke', '#3b82f6');
      outline.setAttribute('stroke-width', '1');
      outline.setAttribute('stroke-dasharray', '4 3');
      outline.setAttribute('vector-effect', 'non-scaling-stroke');
      gCase.appendChild(outline);

      // --- Contenu (clippé) ---
      const content = document.createElementNS(SVG_NS, 'g');
      content.setAttribute('clip-path', `url(#${clipId})`);
      for (const layer of (oc.layers || [])) {
        if (layer.visible === false) continue;
        const gLayer = document.createElementNS(SVG_NS, 'g');
        gLayer.setAttribute('opacity', layer.opacity ?? 1);
        for (const obj of (layer.objects || [])) {
          const gObj = this._buildObjectNode(obj, layer, true);
          gLayer.appendChild(gObj);
        }
        content.appendChild(gLayer);
      }
      gCase.appendChild(content);

      g.appendChild(gCase);
    }

    // --- Textes libres de page (rendu simplifié, hors cases) ---
    const texts = page.texts || [];
    if (texts.length > 0) {
      const gTexts = document.createElementNS(SVG_NS, 'g');
      gTexts.setAttribute('transform', `translate(${-c.x} ${-c.y})`);

      for (const t of texts) {
        const gText = document.createElementNS(SVG_NS, 'g');
        gText.setAttribute('transform',
          `translate(${t.x} ${t.y}) translate(${t.w / 2} ${t.h / 2}) rotate(${t.rotation || 0}) translate(${-t.w / 2} ${-t.h / 2})`);
        gText.setAttribute('opacity', t.opacity ?? 1);

        const fo = document.createElementNS(SVG_NS, 'foreignObject');
        fo.setAttribute('x', 0);
        fo.setAttribute('y', 0);
        fo.setAttribute('width', t.w);
        fo.setAttribute('height', t.h);
        fo.style.pointerEvents = 'none';
        fo.style.overflow = 'visible';

        const ts = t.textStyle || {
          fontFamily: 'system-ui', fontSize: 50, color: '#1e1e2e',
          bold: false, italic: false, underline: false, align: 'center'
        };

        const wrap = document.createElement('div');
        wrap.setAttribute('xmlns', 'http://www.w3.org/1999/xhtml');
        wrap.style.cssText = `
          width: ${t.w}px;
          height: ${t.h}px;
          box-sizing: border-box;
          padding: 10px;
          font-family: ${ts.fontFamily}, sans-serif;
          font-size: ${ts.fontSize}px;
          color: ${ts.color};
          font-weight: ${ts.bold ? '700' : '400'};
          font-style: ${ts.italic ? 'italic' : 'normal'};
          text-decoration: ${ts.underline ? 'underline' : 'none'};
          text-align: ${ts.align};
          line-height: 1.2;
          white-space: pre-wrap;
          overflow-wrap: anywhere;
          word-break: break-word;
        `;
        const hasHtml = t.textHtml && t.textHtml.trim();
        const hasText = t.text && t.text.trim();
        if (hasHtml) {
          wrap.innerHTML = t.textHtml;
        } else if (hasText) {
          wrap.textContent = t.text;
        } else {
          continue;
        }
        fo.appendChild(wrap);
        gText.appendChild(fo);
        gTexts.appendChild(gText);
      }
      g.appendChild(gTexts);
    }

    return g;
  },


  // ----------------------------------------------------------
  // Construit le "d" du path SVG représentant la forme de la case
  // (rect, rect arrondi, ou polygone sculpté)
  // ----------------------------------------------------------
  _buildCasePathD(c) {
    // Polygone sculpté
      if (c.shape?.type === 'polygon' && c.shape.points?.length >= 3) {
      const smooth = c.shape.smoothness || 0;
      const pts = c.shape.points;

      if (smooth > 0) {
        const n = pts.length;
        const t = Math.max(0, Math.min(1, smooth / 100));
        const anchors = [];
        for (let i = 0; i < n; i++) {
          const curr = pts[i];
          const prev = pts[(i - 1 + n) % n];
          const next = pts[(i + 1) % n];
          const midPrev = { x: (prev.x + curr.x) / 2, y: (prev.y + curr.y) / 2 };
          const midNext = { x: (curr.x + next.x) / 2, y: (curr.y + next.y) / 2 };
          anchors.push({
            x: curr.x * (1 - t) + (midPrev.x + midNext.x) / 2 * t,
            y: curr.y * (1 - t) + (midPrev.y + midNext.y) / 2 * t
          });
        }
        let d = `M ${anchors[0].x},${anchors[0].y}`;
        for (let i = 0; i < n; i++) {
          const a = anchors[i];
          const b = anchors[(i + 1) % n];
          const ctrl = pts[(i + 1) % n];
          d += ` Q ${ctrl.x},${ctrl.y} ${b.x},${b.y}`;
        }
        return d + ' Z';
      }

      const strPts = pts.map(p => `${p.x},${p.y}`).join(' ');
      return `M ${strPts} Z`;
    }
    // Ovale (avec arc éventuel)
    if (c.shape?.type === 'ellipse') {
      const cx = c.w / 2;
      const cy = c.h / 2;
      const rx = c.w / 2;
      const ry = c.h / 2;

      if (c.arc && typeof c.arc.startAngle === 'number' && typeof c.arc.endAngle === 'number') {
        const startRad = (c.arc.startAngle * Math.PI) / 180;
        const endRad = (c.arc.endAngle * Math.PI) / 180;
        const sx = cx + Math.cos(startRad) * rx;
        const sy = cy + Math.sin(startRad) * ry;
        const ex = cx + Math.cos(endRad) * rx;
        const ey = cy + Math.sin(endRad) * ry;

        let delta = c.arc.endAngle - c.arc.startAngle;
        while (delta < 0) delta += 360;
        while (delta >= 360) delta -= 360;

        if (delta === 0 || delta >= 359.999) {
          return `M ${cx - rx},${cy} A ${rx},${ry} 0 1 0 ${cx + rx},${cy} A ${rx},${ry} 0 1 0 ${cx - rx},${cy} Z`;
        }

        const largeArc = delta > 180 ? 1 : 0;
        let d = `M ${sx},${sy} A ${rx},${ry} 0 ${largeArc} 1 ${ex},${ey}`;
        if (c.arc.closeSector) d += ' Z';
        return d;
      }

      return `M ${cx - rx},${cy} A ${rx},${ry} 0 1 0 ${cx + rx},${cy} A ${rx},${ry} 0 1 0 ${cx - rx},${cy} Z`;
    }

    // Rectangle (avec arrondi éventuel)
    const r = Math.min(c.stroke?.radius || 0, c.w / 2, c.h / 2);
    if (r <= 0) {
      return `M 0,0 L ${c.w},0 L ${c.w},${c.h} L 0,${c.h} Z`;
    }
    return `M ${r},0 L ${c.w - r},0 A ${r},${r} 0 0 1 ${c.w},${r} L ${c.w},${c.h - r} A ${r},${r} 0 0 1 ${c.w - r},${c.h} L ${r},${c.h} A ${r},${r} 0 0 1 0,${c.h - r} L 0,${r} A ${r},${r} 0 0 1 ${r},0 Z`;
  },

  // ----------------------------------------------------------
  // Convertit un tableau de points en "d" de path SVG
  // ----------------------------------------------------------
  _strokeToPathD(points, smoothness = 0) {
    if (!points || points.length < 2) return '';

    // Pas de lissage : polyligne brute
    if (!smoothness || smoothness <= 0) {
      let d = `M ${points[0].x},${points[0].y}`;
      for (let i = 1; i < points.length; i++) {
        d += ` L ${points[i].x},${points[i].y}`;
      }
      return d;
    }

     // Lissage renforcé : on applique un pré-lissage en plusieurs passes
    // proportionnel au paramètre smoothness, puis on génère des courbes de Bézier.
    const t = Math.max(0, Math.min(1, smoothness / 100));

    // --- Pré-lissage : moyennage glissant sur les points ---
    // Nombre de passes proportionnel à t (0 passe à 0, jusqu'à 6 passes à 100)
    const passes = Math.round(t * 6);
    let pts = points.map(p => ({ x: p.x, y: p.y }));

    for (let pass = 0; pass < passes; pass++) {
      const smoothed = [pts[0]];
      for (let i = 1; i < pts.length - 1; i++) {
        smoothed.push({
          x: (pts[i - 1].x + pts[i].x * 2 + pts[i + 1].x) / 4,
          y: (pts[i - 1].y + pts[i].y * 2 + pts[i + 1].y) / 4
        });
      }
      smoothed.push(pts[pts.length - 1]);
      pts = smoothed;
    }

    // --- Génération des courbes de Bézier quadratiques (passant par les milieux) ---
    const n = pts.length;
    if (n < 3) {
      let d = `M ${pts[0].x},${pts[0].y}`;
      for (let i = 1; i < n; i++) d += ` L ${pts[i].x},${pts[i].y}`;
      return d;
    }

    let d = `M ${pts[0].x},${pts[0].y}`;
    for (let i = 1; i < n - 1; i++) {
      const midX = (pts[i].x + pts[i + 1].x) / 2;
      const midY = (pts[i].y + pts[i + 1].y) / 2;
      d += ` Q ${pts[i].x},${pts[i].y} ${midX},${midY}`;
    }
    // Dernier segment droit
    d += ` L ${pts[n - 1].x},${pts[n - 1].y}`;
    return d;
  },

  // ----------------------------------------------------------
  // Démarrage d'un tracé au mousedown sur la scène
  // ----------------------------------------------------------
  _startStroke(e) {
    const c = this.store.getCase(this.currentCaseId);
    if (!c) return;
    const layer = c.layers.find(l => l.id === this.currentLayerId);
    if (!layer) return;

    // Utilise le repère page réel (0..c.w, 0..c.h) qui tient compte
    // du PAD du SVG (200 px autour). L'ancien calcul c.w / rect.width
    // ignorait le PAD → décalage entre le curseur et le tracé.
    const toSvg = (ev) => {
      const pt = this.eventToPageCoords(ev);
      return { x: Math.round(pt.x), y: Math.round(pt.y) };
    };

    const startPt = toSvg(e);

    // ---------- Gomme ----------
    if (this.drawTool === 'eraser') {
      this._handleEraser(startPt, c, layer, toSvg);
      return;
    }

    // ---------- Remplissage ----------
    if (this.drawTool === 'fill') {
      this._handleFill(startPt, c, layer);
      return;
    }

    // ---------- Pinceau (main levée) ----------
    if (this.drawTool === 'brush') {
      this._handleBrush(startPt, c, layer, toSvg);
      return;
    }

    // ---------- Ligne / Rectangle / Ovale : aperçu pendant le drag ----------
    if (this.drawTool === 'line' || this.drawTool === 'rect' || this.drawTool === 'ellipse') {
      this._handleShape(startPt, c, layer, toSvg);
      return;
    }

    // ---------- Polyligne (bout à bout) ----------
    if (this.drawTool === 'polyline') {
      this._handlePolyline(startPt, c, layer, toSvg);
      return;
    }
      // ---------- Bulle libre ----------
    if (this.drawTool === 'freebubble') {
      this._handleFreeBubble(startPt, c, layer, toSvg);
      return;
    }  
  },

  // ----------------------------------------------------------
  // Gomme
  // ----------------------------------------------------------
  _handleEraser(startPt, c, layer, toSvg) {
    // Clic sur un objet éclairci → on le supprime (et on continue si on glisse)
    const tryErase = (pt) => {
      const t = this._findObjectAt(pt, c, layer);
      if (t) {
        this.store.update(() => {
          layer.objects = layer.objects.filter(o => o.id !== t.id);
          c.modified = true;
        });
        this._hoveredObjectId = null;
        this.render(this.store.getState());
        return true;
      }
      return false;
    };

    tryErase(startPt);

    const onMove = (ev) => {
      tryErase(toSvg(ev));
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      this.store.update(() => {});
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  },
  // ----------------------------------------------------------
  // Cherche un objet (tracé ou forme) au point p sur le calque actif
  // ----------------------------------------------------------
  _findObjectAt(p, c, layer) {
    // On parcourt de haut en bas (dernier ajouté en premier)
    for (let i = layer.objects.length - 1; i >= 0; i--) {
      const o = layer.objects[i];

      if (o.type === 'stroke' && o.points) {
        // Si le tracé est fermé, on teste si le clic est à l'intérieur du polygone
        if (o.closed && o.points.length >= 3) {
          if (this._isPointInPolygon(p, o.points)) return o;
        }
        // Sinon (ou en plus), on teste la proximité avec les points
        for (const pt of o.points) {
          const d = Math.hypot(pt.x - p.x, pt.y - p.y);
          if (d <= 8) return o;
        }
      } else if (o.type === 'shape') {
        const x1 = Math.min(o.x1, o.x2), x2 = Math.max(o.x1, o.x2);
        const y1 = Math.min(o.y1, o.y2), y2 = Math.max(o.y1, o.y2);

            // Ligne : on accepte le clic n'importe où dans la bbox
        // (comme pour les autres formes), OU à proximité du segment
        // (pour ne pas être pénalisé sur les lignes obliques).
        if (o.shape === 'line') {
          if (p.x >= x1 && p.x <= x2 && p.y >= y1 && p.y <= y2) return o;
          const d = this._distToSegment(p, { x: o.x1, y: o.y1 }, { x: o.x2, y: o.y2 });
          if (d <= 8) return o;
        }
        // Rectangle / ovale : on teste par bounding box
        else {
          if (p.x >= x1 && p.x <= x2 && p.y >= y1 && p.y <= y2) return o;
        }
      }
    }
    return null;
  },
  
  // ----------------------------------------------------------
  // Applique un effet visuel sur l'objet survolé
  // ----------------------------------------------------------
  _applyHoverHighlight(objId) {
    // Retire l'effet sur tous les objets
    this.svgEl.querySelectorAll('.comp-obj-g').forEach(g => {
      g.classList.remove('hover-erase');
    });
    if (!objId) return;
    const g = this.svgEl.querySelector(`[data-object-id="${objId}"]`);
    if (g) g.classList.add('hover-erase');
  },

  // Distance d'un point p à un segment [a, b]
  _distToSegment(p, a, b) {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const lenSq = dx * dx + dy * dy;
    if (lenSq === 0) return Math.hypot(p.x - a.x, p.y - a.y);
    let t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
  },


  // ----------------------------------------------------------
  // Teste si un point est à l'intérieur d'un polygone (ray casting)
  // ----------------------------------------------------------
  _isPointInPolygon(p, points) {
    let inside = false;
    const n = points.length;
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const xi = points[i].x, yi = points[i].y;
      const xj = points[j].x, yj = points[j].y;
      const intersect = ((yi > p.y) !== (yj > p.y)) &&
        (p.x < (xj - xi) * (p.y - yi) / (yj - yi) + xi);
      if (intersect) inside = !inside;
    }
    return inside;
  },

  // ----------------------------------------------------------
  // Projette un point p sur le segment [a, b]
  // Retourne { x, y, t, dist } où t ∈ [0,1] est la position
  // relative sur le segment, et dist la distance perpendiculaire.
  // ----------------------------------------------------------
  _projectPointOnSegment(p, a, b) {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const lenSq = dx * dx + dy * dy;
    if (lenSq === 0) {
      const d = Math.hypot(p.x - a.x, p.y - a.y);
      return { x: a.x, y: a.y, t: 0, dist: d };
    }
    let t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq;
    t = Math.max(0, Math.min(1, t));
    const projX = a.x + t * dx;
    const projY = a.y + t * dy;
    const dist = Math.hypot(p.x - projX, p.y - projY);
    return { x: projX, y: projY, t, dist };
  },
    // ----------------------------------------------------------
  // Bulle libre (clic-glisser pour dessiner à main levée)
  // ----------------------------------------------------------
  _handleFreeBubble(startPt, c, layer, toSvg) {
    const points = [startPt];

    // Aperçu pendant le drag
    const preview = document.createElementNS(SVG_NS, 'path');
    preview.setAttribute('fill', 'none');
    preview.setAttribute('stroke', this.drawColor);
    preview.setAttribute('stroke-width', this.drawWidth);
    preview.setAttribute('stroke-linecap', 'round');
    preview.setAttribute('stroke-linejoin', 'round');
    preview.setAttribute('pointer-events', 'none');
    preview.setAttribute('opacity', '0.7');
    this.svgEl.appendChild(preview);

    const onMove = (ev) => {
      const pt = toSvg(ev);
      // Filtre anti-doublons : on n'ajoute que si on a bougé d'au moins 2 px
      const last = points[points.length - 1];
      if (Math.hypot(pt.x - last.x, pt.y - last.y) >= 2) {
        points.push(pt);
        // Aperçu : tracé brut pour l'instant
        let d = `M ${points[0].x},${points[0].y}`;
        for (let i = 1; i < points.length; i++) {
          d += ` L ${points[i].x},${points[i].y}`;
        }
        preview.setAttribute('d', d);
      }
    };

    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      preview.remove();

      // Trop peu de points → on abandonne
      if (points.length < 4) return;

      // Bounding box des points
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const p of points) {
        if (p.x < minX) minX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.x > maxX) maxX = p.x;
        if (p.y > maxY) maxY = p.y;
      }
      const w = Math.max(20, maxX - minX);
      const h = Math.max(20, maxY - minY);
      const x = Math.round(minX);
      const y = Math.round(minY);

      // Points relatifs au bbox, normalisés (0..1 en x, 0..1 en y)
      const norm = points.map(p => ({
        x: (p.x - minX) / w,
        y: (p.y - minY) / h
      }));

      // Simplification : on garde au plus 120 points (sous-échantillonnage)
      let simplified = norm;
      if (simplified.length > 120) {
        const step = simplified.length / 120;
        const out = [];
        for (let i = 0; i < 120; i++) {
          out.push(simplified[Math.floor(i * step)]);
        }
        out.push(simplified[simplified.length - 1]);
        simplified = out;
      }

      const obj = {
        id: crypto.randomUUID(),
        type: 'bubble',
        shape: 'free',
        x, y, w, h,
        rotation: 0,
        opacity: 1,
        radius: 0,
        bumps: 10,
        bumpDepth: 0.25,
        lineWidth: this.drawWidth,
        tailDotScale: 1,
        text: '',
        textStyle: {
          fontFamily: 'system-ui',
          fontSize: 16,
          color: '#1e1e2e',
          bold: false,
          italic: false,
          underline: false,
          align: 'center'
        },
        tail: null,
        // Points normalisés (0..1) et lissage
        freePoints: simplified,
        freeSmoothness: 50
      };

      this._pushHistory();
      this.store.update(() => {
        layer.objects.push(obj);
        c.modified = true;
      });
      this.selectedObjectId = obj.id;
      if (!this._multiTraceMode) this._activateSelectTool();
      this.render(this.store.getState());
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  },
  // ----------------------------------------------------------
  // Pinceau (main levée)
  // ----------------------------------------------------------
  _handleBrush(startPt, c, layer, toSvg) {
    const obj = {
      id: crypto.randomUUID(),
      type: 'stroke',
      points: [startPt],
      color: this.drawColor,
      width: this.drawWidth,
      // Pendant le tracé : smoothness = 0 (rapide, pas de lissage).
      // Le lissage final sera appliqué au relâchement.
      smoothness: 0
    };
    this._pushHistory();
    this.store.update(() => {
      layer.objects.push(obj);
      c.modified = true;
    });
    this.render(this.store.getState());

    const onMove = (ev) => {
      const pt = toSvg(ev);

      // Anti-doublon : ignore le point si on n'a pas bougé d'au moins 1 px
      const last = obj.points[obj.points.length - 1];
      if (last && Math.abs(pt.x - last.x) < 1 && Math.abs(pt.y - last.y) < 1) return;

      obj.points.push(pt);

      // CORRECTION : mettre à jour TOUS les <g> de l'objet
      // (couche overflow ET couche principale). Avant, querySelector
      // ne touchait que l'overflow (recouverte par le fond blanc),
      // donc le tracé visible n'apparaissait qu'au relâchement.
      const d = this._strokeToPathD(obj.points, 0);
      this.svgEl.querySelectorAll(`.comp-obj-g[data-object-id="${obj.id}"]`)
        .forEach(g => {
          const p = g.querySelector('path');
          if (p) p.setAttribute('d', d);
        });
    };

    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      // Applique le lissage final une seule fois au relâchement
      obj.smoothness = 50;

      // Détecte si le tracé revient près de son point de départ :
      // dans ce cas, on propose à l'utilisateur de fermer la forme
      // (comme pour la polyligne). Seuil : 25 px.
      const firstPt = obj.points[0];
      const lastPt = obj.points[obj.points.length - 1];
      const loops =
        obj.points.length >= 4 &&
        Math.hypot(lastPt.x - firstPt.x, lastPt.y - firstPt.y) < 25;

      // Finalise le tracé (commun aux deux branches).
      // Si closed=true, on ajoute la couleur de remplissage par défaut
      // pour que la forme soit blanche et remplie (sinon elle serait
      // transparente à l'intérieur).
      const finish = (closed) => {
        if (closed) {
          this._pushHistory();
          obj.closed = true;
          if (!obj.fill || obj.fill === 'none') obj.fill = '#ffffff';
        }
        this.store.update(() => {}, { silent: true });
        this.selectedObjectId = obj.id;
        if (!this._multiTraceMode) this._activateSelectTool();
        this.render(this.store.getState());
      };

      if (loops) {
        // Ouvre la fenêtre "Fermer la forme ?" (asynchrone : on ne
        // sait pas à l'avance ce que l'utilisateur va répondre).
        this._showBrushCloseDialog((result) => {
          finish(result === 'yes');
        });
      } else {
        finish(false);
      }
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  },

  // ----------------------------------------------------------
  // Ligne droite / Rectangle / Ovale (aperçu pendant le drag)
  // ----------------------------------------------------------
  _handleShape(startPt, c, layer, toSvg) {
    const kind = this.drawTool;

    const preview = document.createElementNS(SVG_NS, 'g');
    preview.setAttribute('opacity', '0.7');
    this.svgEl.appendChild(preview);

    let endPt = startPt;

    const buildSvgElement = () => {
      preview.innerHTML = '';
      const d = this._buildShapePath(kind, startPt, endPt, false);
      const path = document.createElementNS(SVG_NS, 'path');
      path.setAttribute('d', d);
      path.setAttribute('fill', kind === 'line' ? 'none' : this._fillOrDefault());
      path.setAttribute('stroke', this.drawColor);
      path.setAttribute('stroke-width', this.drawWidth);
      path.setAttribute('stroke-linecap', 'round');
      path.setAttribute('stroke-linejoin', 'round');
      preview.appendChild(path);
    };
    buildSvgElement();

    const onMove = (ev) => {
      endPt = toSvg(ev);
      if (ev.shiftKey) {
        endPt = this._constrainShape(kind, startPt, endPt);
      }
      buildSvgElement();
    };

    const onUp = (ev) => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      preview.remove();

      // Ignore si trop petit
      if (Math.hypot(endPt.x - startPt.x, endPt.y - startPt.y) < 4) return;

           const obj = {
        id: crypto.randomUUID(),
        type: 'shape',
        shape: kind,
        x1: startPt.x, y1: startPt.y,
        x2: endPt.x, y2: endPt.y,
        color: this.drawColor,
        fill: kind === 'line' ? 'none' : this.fillColor,
        width: this.drawWidth,
        radius: 0,
        sculpt: { active: false, points: null }
      };
      this._pushHistory();
      this.store.update(() => {
        layer.objects.push(obj);
        c.modified = true;
      }, { silent: true });
      this.selectedObjectId = obj.id;
      // En mode multi-tracé, on garde l'outil actif (pas de retour
      // en mode Sélection).
      if (!this._multiTraceMode) this._activateSelectTool();
      this.render(this.store.getState());
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  },
   // ----------------------------------------------------------
  // Polyligne persistante (clic, clic, clic… clic droit pour finir)
  // ----------------------------------------------------------
  _handlePolyline(startPt, c, layer, toSvg) {
    // Si une polyligne est déjà en cours, on ne fait rien
    // (le clic est géré par les listeners globaux)
    if (this._polylineActive) return;

    this._polylineActive = true;
    this._polylinePoints = [startPt];
    this._polylineLayer = layer;
    this._polylineCase = c;
    this._polylineToSvg = toSvg;

    // Trace de prévisualisation (dans le SVG, pas dans le store)
    const preview = document.createElementNS(SVG_NS, 'path');
    preview.setAttribute('fill', 'none');
    preview.setAttribute('stroke', this.drawColor);
    preview.setAttribute('stroke-width', this.drawWidth);
    preview.setAttribute('stroke-linecap', 'round');
    preview.setAttribute('stroke-linejoin', 'round');
    preview.setAttribute('pointer-events', 'none');
    preview.setAttribute('class', 'comp-polyline-preview');
    this.svgEl.appendChild(preview);
    this._polylinePreview = preview;

    // Marqueur du dernier point posé
    const lastDot = document.createElementNS(SVG_NS, 'circle');
    lastDot.setAttribute('fill', this.drawColor);
    lastDot.setAttribute('stroke', '#ffffff');
    lastDot.setAttribute('stroke-width', '2');
    lastDot.setAttribute('r', '5');
    lastDot.setAttribute('pointer-events', 'none');
    lastDot.setAttribute('class', 'comp-polyline-dot');
    this.svgEl.appendChild(lastDot);
    this._polylineDot = lastDot;

    // Ligne d'aperçu (dernier point → curseur)
    const previewLine = document.createElementNS(SVG_NS, 'path');
    previewLine.setAttribute('fill', 'none');
    previewLine.setAttribute('stroke', this.drawColor);
    previewLine.setAttribute('stroke-width', this.drawWidth);
    previewLine.setAttribute('stroke-linecap', 'round');
    previewLine.setAttribute('stroke-dasharray', '4 4');
    previewLine.setAttribute('opacity', '0.5');
    previewLine.setAttribute('pointer-events', 'none');
    previewLine.setAttribute('class', 'comp-polyline-preview-line');
    this.svgEl.appendChild(previewLine);
    this._polylinePreviewLine = previewLine;

    // Met à jour l'affichage
    this._updatePolylinePreview();

    // Handlers globaux
    this._polylineMoveHandler = (e) => {
      if (!this._polylineActive) return;
      if (this._polylinePaused) return;  // suspendu pendant la fenêtre
      const pt = toSvg(e);
      this._polylineCursor = pt;
      this._updatePolylinePreview();
    };
    this._polylineClickHandler = (e) => {
      if (!this._polylineActive) return;
      if (this._polylinePaused) return;  // ignoré pendant la fenêtre
      // Clic gauche : ajoute un point
      if (e.button === 0) {
        // On ajoute seulement si on est dans la zone de dessin
        const rect = this.svgEl.getBoundingClientRect();
        if (e.clientX < rect.left || e.clientX > rect.right ||
            e.clientY < rect.top || e.clientY > rect.bottom) return;
        e.preventDefault();
        e.stopPropagation();

        // Si on a au moins 3 points, vérifie la proximité avec le premier
        if (this._polylinePoints.length >= 3) {
          const first = this._polylinePoints[0];
          const cursor = toSvg(e);
          const dist = Math.hypot(cursor.x - first.x, cursor.y - first.y);

          if (dist < 20) {
            // Ajoute le point à la position du clic AVANT d'ouvrir
            // la fenêtre, pour qu'il soit retenu comme point de fermeture.
            this._polylinePoints.push(cursor);
            this._updatePolylinePreview();
            // Ouvre la fenêtre (qui va suspendre le suivi du curseur)
            this._showPolylineCloseDialog();
            return;
          }
        }

        const pt = toSvg(e);
        this._polylinePoints.push(pt);
        this._updatePolylinePreview();
      }
    };
    this._polylineRightClickHandler = (e) => {
      if (!this._polylineActive) return;
      e.preventDefault();
      e.stopPropagation();
      this._finishPolyline(false); // clic droit = terminer sans fermer
    };
    this._polylineEscHandler = (e) => {
      if (!this._polylineActive) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        this._cancelPolyline();
      }
    };

    window.addEventListener('mousemove', this._polylineMoveHandler);
    window.addEventListener('mousedown', this._polylineClickHandler);
    window.addEventListener('contextmenu', this._polylineRightClickHandler);
    window.addEventListener('keydown', this._polylineEscHandler);
  },

  // ----------------------------------------------------------
  // Met à jour l'aperçu de la polyligne (segments posés + ligne vers curseur)
  // ----------------------------------------------------------
  _updatePolylinePreview() {
    if (!this._polylineActive || !this._polylinePreview) return;

    const pts = this._polylinePoints;
    if (pts.length === 0) return;

    // Tracé des segments posés
    let d = `M ${pts[0].x},${pts[0].y}`;
    for (let i = 1; i < pts.length; i++) {
      d += ` L ${pts[i].x},${pts[i].y}`;
    }
    this._polylinePreview.setAttribute('d', d);

    // Marqueur du dernier point
    const last = pts[pts.length - 1];
    this._polylineDot.setAttribute('cx', last.x);
    this._polylineDot.setAttribute('cy', last.y);

    // Ligne vers le curseur
    if (this._polylineCursor) {
      const cursor = this._polylineCursor;
      this._polylinePreviewLine.setAttribute(
        'd',
        `M ${last.x},${last.y} L ${cursor.x},${cursor.y}`
      );
    } else {
      this._polylinePreviewLine.setAttribute('d', '');
    }
  },

  // ----------------------------------------------------------
  // Fenêtre "Fermer la forme ?" pendant une polyligne
  // ----------------------------------------------------------
  _showPolylineCloseDialog() {
    // Si une fenêtre est déjà ouverte, on ne fait rien
    if (document.querySelector('.comp-polyline-close-backdrop')) return;

    // Suspend le suivi du curseur tant que la fenêtre est ouverte :
    // la polyligne est figée sur le point qu'on vient de poser.
    this._polylinePaused = true;
    this._polylineCursor = null;
    this._updatePolylinePreview();

    const backdrop = document.createElement('div');
    backdrop.className = 'comp-polyline-close-backdrop';
    backdrop.innerHTML = `
      <div class="comp-polyline-close-box">
        <p>Fermer la forme ?</p>
        <div class="comp-polyline-close-actions">
          <button data-action="cancel">Non</button>
          <button data-action="confirm" class="primary">Oui</button>
        </div>
      </div>
    `;

    const close = () => {
      backdrop.remove();
      this._polylinePaused = false;
    };

    backdrop.querySelector('[data-action="cancel"]').addEventListener('click', () => {
      // Annulation : on retire le point ajouté pour ne pas perturber
      // la suite de la polyligne.
      if (this._polylinePoints && this._polylinePoints.length > 0) {
        this._polylinePoints.pop();
        this._updatePolylinePreview();
      }
      close();
    });
    backdrop.querySelector('[data-action="confirm"]').addEventListener('click', () => {
      close();
      this._finishPolyline(true); // true = fermer la forme
    });

    // Fermer avec Échap (équivalent à "Non")
    const escHandler = (e) => {
      if (e.key === 'Escape') {
        if (this._polylinePoints && this._polylinePoints.length > 0) {
          this._polylinePoints.pop();
          this._updatePolylinePreview();
        }
        close();
        window.removeEventListener('keydown', escHandler);
      }
    };
    window.addEventListener('keydown', escHandler);

    document.body.appendChild(backdrop);
  },

  // ----------------------------------------------------------
  // Fenêtre "Fermer la forme ?" pour l'outil Brush (dessin à main levée).
  // Appelée quand le tracé revient près de son point de départ.
  // callback('yes') ou callback('no') selon la réponse.
  // ----------------------------------------------------------
  _showBrushCloseDialog(callback) {
    // Évite les doublons si une fenêtre est déjà ouverte
    if (document.querySelector('.comp-polyline-close-backdrop')) return;

    const backdrop = document.createElement('div');
    backdrop.className = 'comp-polyline-close-backdrop';
    backdrop.innerHTML = `
      <div class="comp-polyline-close-box">
        <p>Fermer la forme ?</p>
        <div class="comp-polyline-close-actions">
          <button data-action="cancel">Non</button>
          <button data-action="confirm" class="primary">Oui</button>
        </div>
      </div>
    `;

    let resolved = false;
    const close = (result) => {
      if (resolved) return;
      resolved = true;
      backdrop.remove();
      window.removeEventListener('keydown', escHandler);
      if (typeof callback === 'function') callback(result);
    };

    const escHandler = (e) => {
      if (e.key === 'Escape') close('no');
    };

    backdrop.querySelector('[data-action="cancel"]').addEventListener('click', () => close('no'));
    backdrop.querySelector('[data-action="confirm"]').addEventListener('click', () => close('yes'));
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) close('no');
    });
    window.addEventListener('keydown', escHandler);

    document.body.appendChild(backdrop);
  },

   // ----------------------------------------------------------
  // Termine la polyligne (clic droit ou confirmation de fermeture)
  // closeShape : true pour fermer proprement le polygone
  // ----------------------------------------------------------
  _finishPolyline(closeShape = false) {
    if (!this._polylineActive) return;

    const pts = this._polylinePoints;
    const c = this._polylineCase;
    const layer = this._polylineLayer;

    this._cleanupPolyline();

    if (pts.length < 2) {
      this.render(this.store.getState());
      return;
    }

    // Si on ferme, on remplace le dernier point par le premier
    // (pour ne pas avoir de "pixel qui dépasse")
    let finalPoints = pts.map(p => ({ ...p }));
    if (closeShape && pts.length >= 3) {
      // Retire le dernier point s'il est proche du premier (doublon)
      const first = finalPoints[0];
      const last = finalPoints[finalPoints.length - 1];
      if (Math.hypot(last.x - first.x, last.y - first.y) < 20) {
        finalPoints.pop();
      }
    }

    const obj = {
      id: crypto.randomUUID(),
      type: 'stroke',
      points: finalPoints,
      color: this.drawColor,
      width: this.drawWidth,
      smoothness: 0,
      closed: !!closeShape,
      opacity: 1
    };

    this._pushHistory();
    this.store.update(() => {
      layer.objects.push(obj);
      c.modified = true;
    });
    this.selectedObjectId = obj.id;
    if (!this._multiTraceMode) this._activateSelectTool();
    this.render(this.store.getState());
  },
  // ----------------------------------------------------------
  // Annule la polyligne en cours (Échap)
  // ----------------------------------------------------------
  _cancelPolyline() {
    if (!this._polylineActive) return;
    this._cleanupPolyline();
    this.render(this.store.getState());
  },

  // ----------------------------------------------------------
  // Nettoie l'état et les éléments SVG de la polyligne
  // ----------------------------------------------------------
  _cleanupPolyline() {
    this._polylineActive = false;
    this._polylinePaused = false;
    this._polylinePoints = null;
    this._polylineLayer = null;
    this._polylineCase = null;
    this._polylineToSvg = null;
    this._polylineCursor = null;

    if (this._polylinePreview) { this._polylinePreview.remove(); this._polylinePreview = null; }
    if (this._polylineDot) { this._polylineDot.remove(); this._polylineDot = null; }
    if (this._polylinePreviewLine) { this._polylinePreviewLine.remove(); this._polylinePreviewLine = null; }

    if (this._polylineMoveHandler) { window.removeEventListener('mousemove', this._polylineMoveHandler); this._polylineMoveHandler = null; }
    if (this._polylineClickHandler) { window.removeEventListener('mousedown', this._polylineClickHandler); this._polylineClickHandler = null; }
    if (this._polylineRightClickHandler) { window.removeEventListener('contextmenu', this._polylineRightClickHandler); this._polylineRightClickHandler = null; }
    if (this._polylineEscHandler) { window.removeEventListener('keydown', this._polylineEscHandler); this._polylineEscHandler = null; }
  },

  // ----------------------------------------------------------
  // Remplissage
  // ----------------------------------------------------------
  _handleFill(pt, c, layer) {
    // Vérifie que la couleur est bien une chaîne hexadécimale
    const fillColor = (typeof this.drawColor === 'string' && this.drawColor.startsWith('#'))
      ? this.drawColor
      : '#1e1e2e';

    // Parcourt les objets du haut vers le bas (dernier ajouté en premier)
    for (let i = layer.objects.length - 1; i >= 0; i--) {
      const o = layer.objects[i];

      // Cas 1 : forme géométrique (rect, ovale, ligne)
      if (o.type === 'shape') {
        const x1 = Math.min(o.x1, o.x2), x2 = Math.max(o.x1, o.x2);
        const y1 = Math.min(o.y1, o.y2), y2 = Math.max(o.y1, o.y2);
        if (pt.x >= x1 && pt.x <= x2 && pt.y >= y1 && pt.y <= y2) {
          this._pushHistory();
          this.store.update(() => {
            o.fill = fillColor;
            c.modified = true;
          });
          this.render(this.store.getState());
          return;
        }
      }

      // Cas 2 : tracé fermé (polygone vectoriel)
      if (o.type === 'stroke' && o.closed && o.points && o.points.length >= 3) {
        if (this._isPointInPolygon(pt, o.points)) {
          this._pushHistory();
          this.store.update(() => {
            o.fill = fillColor;
            c.modified = true;
          });
          this.render(this.store.getState());
          return;
        }
      }
    }
  },

    // ----------------------------------------------------------
  // Drag d'un sommet de sculpture de bulle
  // (recherche robuste par id dans la case courante, pour éviter
  //  les problèmes d'objets clonés par le store)
  // ----------------------------------------------------------
  startBubbleSculptDragNew(e, objId, index) {
    const c = this.store.getCase(this.currentCaseId);
    if (!c) return;

    let obj = null;
    for (const layer of c.layers || []) {
      const found = (layer.objects || []).find(o => o.id === objId);
      if (found) { obj = found; break; }
    }
    if (!obj || !obj.sculpt?.points || !obj.sculpt.points[index]) return;

    this._pushHistory();

    const startMouse = this.eventToPageCoords(e);
    const origPt = { ...obj.sculpt.points[index] };

    const onMove = (ev) => {
      const { x, y } = this.eventToPageCoords(ev);
      const dx = x - startMouse.x;
      const dy = y - startMouse.y;
      const c2 = this.store.getCase(this.currentCaseId);
      if (!c2) return;
      let o2 = null;
      for (const layer of c2.layers || []) {
        const found = (layer.objects || []).find(o => o.id === objId);
        if (found) { o2 = found; break; }
      }
      if (!o2 || !o2.sculpt?.points) return;
      o2.sculpt.points[index] = {
        x: origPt.x + dx,
        y: origPt.y + dy
      };
      this._quickUpdateBubble(o2);
    };

    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      this.store.update(() => {}, { silent: true });
      this.render(this.store.getState());
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  },

  // ----------------------------------------------------------
  // Supprime un sommet de sculpture (clic droit sur un rond)
  // ----------------------------------------------------------
  removeBubbleSculptVertexNew(objId, index) {
    this.store.update(() => {
      const c = this.store.getCase(this.currentCaseId);
      if (!c) return;
      let o = null;
      for (const layer of c.layers || []) {
        const found = (layer.objects || []).find(ob => ob.id === objId);
        if (found) { o = found; break; }
      }
      if (!o || !o.sculpt?.points) return;
      if (o.sculpt.points.length <= 3) return;
      o.sculpt.points.splice(index, 1);
      c.modified = true;
    });
    this.render(this.store.getState());
  },
    // ----------------------------------------------------------
  // Drag d'une poignée de base de queue (q1 ou q2)
  // ----------------------------------------------------------
   startBubbleTailBaseDrag(e, objId, which) {
    const found = this._findObject(objId);
    if (!found) return;
    const obj = found.obj;
    if (obj.type !== 'bubble' || !obj.tail) return;

    this._pushHistory();

    const cx = obj.w / 2;
    const cy = obj.h / 2;
    const bbox = this._getObjectBBox(obj);
    const centerX = bbox.x + bbox.w / 2;
    const centerY = bbox.y + bbox.h / 2;

    // Position de la poignée au moment du mousedown (en absolu)
    const startTailData = this._computeBubbleTailData(obj);
    const startPoint = which === 'q1' ? startTailData.q1 : startTailData.q2;
    const handleStartAbsX = obj.x + startPoint.x;
    const handleStartAbsY = obj.y + startPoint.y;

    // Offset courant (radians)
    const startOff = which === 'q1' ? (obj.tail.q1Offset || 0) : (obj.tail.q2Offset || 0);

    // Angle du tip et angle de l'ancre centrale (à partir du centre de la bulle)
    const tipAngle = Math.atan2(obj.tail.y - centerY, obj.tail.x - centerX);

    const onMove = (ev) => {
      // Coordonnées du curseur dans le repère du SVG (absolu)
      const { x: mx, y: my } = this.eventToPageCoords(ev);

      // Angle du curseur par rapport au centre de la bulle
      const cursorAngle = Math.atan2(my - centerY, mx - centerX);

      // Angle du point de départ (position initiale de la poignée)
      // par rapport au centre de la bulle — c'est l'angle de la base.
      const handleStartAngle = Math.atan2(
        handleStartAbsY - centerY,
        handleStartAbsX - centerX
      );

      // Différence entre l'angle visé et l'angle initial de la poignée.
      let delta = cursorAngle - handleStartAngle;
      while (delta > Math.PI) delta -= 2 * Math.PI;
      while (delta < -Math.PI) delta += 2 * Math.PI;

      // L'offset est appliqué à l'angle d'ancrage de la base
      // (anchorAngle ± dAng + offset), et anchorAngle dépend du tip.
      // Comme les deux angles tournent autour du même centre,
      // un delta sur l'angle visé équivaut à un delta sur l'offset.
      const newOff = startOff + delta;

      // Bornes : ±75° environ pour éviter que q1 traverse q2
      const bounded = Math.max(-Math.PI * 0.42, Math.min(Math.PI * 0.42, newOff));

      if (which === 'q1') obj.tail.q1Offset = bounded;
      else                 obj.tail.q2Offset = bounded;
      this._quickUpdateBubble(obj);
    };

    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      this.store.update(() => {}, { silent: true });
      this.render(this.store.getState());
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  },
    // ----------------------------------------------------------
  // Drag de la poignée de queue (phylactère)
  // ----------------------------------------------------------
  startBubbleTailDrag(e, objId) {
    const found = this._findObject(objId);
    if (!found) return;
    const obj = found.obj;
    if (obj.type !== 'bubble') return;

    this._pushHistory();

    // Si pas encore de queue, on en crée une au point actuel
    if (!obj.tail) {
      const bbox = this._getObjectBBox(obj);
      const cx = bbox.x + bbox.w / 2;
      const cy = bbox.y + bbox.h / 2;
      const angle = Math.PI / 4;
      obj.tail = {
        x: cx + Math.cos(angle) * (bbox.w / 2),
        y: cy + Math.sin(angle) * (bbox.h / 2)
      };
      this.store.update(() => {
        const c = this.store.getCase(this.currentCaseId);
        if (c) c.modified = true;
      });
    }

    const onMove = (ev) => {
      const { x, y } = this.eventToPageCoords(ev);
      // Préserve les offsets de base existants (q1Offset, q2Offset)
      // sinon ils sont écrasés à chaque déplacement du tip.
      obj.tail = {
        x, y,
        q1Offset: obj.tail?.q1Offset,
        q2Offset: obj.tail?.q2Offset
      };
      this._quickUpdateBubble(obj);
    };

    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      this.store.update(() => {}, { silent: true });
      this.render(this.store.getState());
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  },
  // ----------------------------------------------------------
  // Édition du texte libre (contenteditable HTML)
  // ----------------------------------------------------------
  startTextEdit(objId) {
    const found = this._findObject(objId);
    if (!found) return;
    const obj = found.obj;
    if (obj.type !== 'text') return;

    if (this._textEditActive) {
      this._endTextEdit();
    }
    this._textEditActive = true;

    const rect = this.svgEl.getBoundingClientRect();
    const c = this.store.getCase(this.currentCaseId);
    if (!c) return;
    const scaleX = rect.width / c.w;
    const scaleY = rect.height / c.h;

    const overlay = document.createElement('div');
    overlay.className = 'comp-text-edit-overlay';

    // Normalise obj.textStyle : s'il n'existe pas, on le crée sur l'objet
    // (et pas seulement dans une variable locale). Ainsi, les handlers
    // des sliders de la toolbar peuvent le modifier sans planter.
    if (!obj.textStyle) {
      obj.textStyle = {
        fontFamily: 'system-ui', fontSize: 24, color: '#1e1e2e',
        bold: false, italic: false, underline: false, align: 'center'
      };
    }
    const ts = obj.textStyle;

    // Snapshot pour restaurer en cas d'annulation (Échap ou clic hors).
    // Copie shallow : tous les champs sont plats.
    const originalTextStyleSnapshot = { ...ts };

    const overlayLeft = rect.left + obj.x * scaleX;
    const overlayTop = rect.top + obj.y * scaleY;
    const overlayWidth = obj.w * scaleX;
    const overlayHeight = obj.h * scaleY;

    overlay.style.cssText = `
      position: fixed;
      left: ${overlayLeft}px;
      top: ${overlayTop}px;
      width: ${overlayWidth}px;
      height: ${overlayHeight}px;
      padding: 10px;
      box-sizing: border-box;
      border: 2px dashed #3b82f6;
      background: rgba(255, 255, 255, 0.97);
      color: ${ts.color};
      font-family: ${ts.fontFamily}, sans-serif;
      font-size: ${ts.fontSize * Math.min(scaleX, scaleY)}px;
      font-weight: ${ts.bold ? '700' : '400'};
      font-style: ${ts.italic ? 'italic' : 'normal'};
      text-decoration: ${ts.underline ? 'underline' : 'none'};
      text-align: ${ts.align};
      line-height: ${ts.lineHeight ?? 1.25};
      letter-spacing: ${(ts.letterSpacing ?? 0) * Math.min(scaleX, scaleY)}px;
      outline: none;
      z-index: 9999;
      overflow: auto;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      word-break: break-word;
      display: flex;
      flex-direction: column;
      justify-content: flex-start;
      align-items: stretch;
    `;

    // Wrapper interne : garde le contenu en flux inline.
    // (L'overlay est en display:flex/column, donc chaque enfant direct
    // deviendrait un flex-item sur sa propre ligne — un <span> inline
    // inséré par un changement de couleur/taille ferait donc un saut
    // de ligne. On met tout le contenu dans un seul <div> block.)
    const contentBlock = document.createElement('div');
    contentBlock.className = 'comp-text-content';
    contentBlock.contentEditable = 'true';
    contentBlock.style.cssText = 'width:100%;white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word;outline:none;';
    if (obj.textHtml && obj.textHtml.trim()) {
      contentBlock.innerHTML = obj.textHtml;
    } else if (obj.text && obj.text.trim()) {
      contentBlock.textContent = obj.text;
    }
    overlay.appendChild(contentBlock);

    document.body.appendChild(overlay);
    this._textEditOverlay = overlay;
    this._textEditContentBlock = contentBlock;

    contentBlock.focus();

    // Place le curseur à la fin du contentBlock.
    const range = document.createRange();
    range.selectNodeContents(contentBlock);
    range.collapse(false);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);

    // --- Barre de styles flottante ---
    const toolbar = document.createElement('div');
    toolbar.className = 'comp-text-toolbar';
    const toolbarTop = (overlayTop + overlayHeight + 6 > window.innerHeight - 50)
      ? Math.max(4, overlayTop - 46)
      : overlayTop + overlayHeight + 6;
    toolbar.style.cssText = `
      position: fixed;
      left: ${overlayLeft}px;
      top: ${toolbarTop}px;
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 6px 8px;
      background: #ffffff;
      border: 1px solid #dcdce0;
      border-radius: 6px;
      box-shadow: 0 2px 8px rgba(0,0,0,0.12);
      z-index: 10000;
      font-family: system-ui, sans-serif;
      font-size: 12px;
      color: #1e1e2e;
      white-space: nowrap;
    `;
    toolbar.innerHTML = `
      <select data-cmd="font" style="padding:3px 4px;font-size:12px;border:1px solid #dcdce0;border-radius:4px;">
        ${buildFontOptionsHTML(ts.fontFamily || 'system-ui')}
      </select>
      <div class="comp-size-control" style="display:inline-flex;flex-direction:column;gap:2px;align-items:stretch;">
        <input type="number" data-cmd="size" min="5" max="200" step="1" value="24" style="width:58px;padding:2px 4px;font-size:12px;border:1px solid #dcdce0;border-radius:4px;text-align:center;">
        <select data-cmd="size-preset" style="width:58px;padding:1px 2px;font-size:11px;border:1px solid #dcdce0;border-radius:4px;cursor:pointer;">
          <option value="">—</option>
          <option value="12">12</option>
          <option value="14">14</option>
          <option value="16">16</option>
          <option value="18">18</option>
          <option value="20">20</option>
          <option value="24">24</option>
          <option value="28">28</option>
          <option value="32">32</option>
          <option value="36">36</option>
          <option value="40">40</option>
          <option value="48">48</option>
          <option value="56">56</option>
          <option value="64">64</option>
          <option value="72">72</option>
          <option value="90">90</option>
          <option value="120">120</option>
        </select>
      </div>
      <input type="color" data-cmd="color" value="#1e1e2e" style="width:28px;height:24px;padding:0;border:1px solid #dcdce0;border-radius:4px;cursor:pointer;">
      <button data-cmd="bold" style="width:26px;height:26px;border:1px solid #dcdce0;border-radius:4px;background:#f0f0f3;cursor:pointer;font-weight:700;">B</button>
      <button data-cmd="italic" style="width:26px;height:26px;border:1px solid #dcdce0;border-radius:4px;background:#f0f0f3;cursor:pointer;font-style:italic;">I</button>
      <button data-cmd="underline" style="width:26px;height:26px;border:1px solid #dcdce0;border-radius:4px;background:#f0f0f3;cursor:pointer;text-decoration:underline;">U</button>
      <div style="display:inline-flex;flex-direction:column;gap:1px;align-items:stretch;">
        <span style="font-size:10px;color:#666;text-align:center;">Inter.</span>
        <input type="range" data-cmd="line-height" min="0.8" max="2.5" step="0.05" value="${ts.lineHeight ?? 1.25}" style="width:70px;">
      </div>
      <div style="display:inline-flex;flex-direction:column;gap:1px;align-items:stretch;">
        <span style="font-size:10px;color:#666;text-align:center;">Esp.</span>
        <input type="range" data-cmd="letter-spacing" min="-2" max="10" step="0.5" value="${ts.letterSpacing ?? 0}" style="width:70px;">
      </div>
    `;
    document.body.appendChild(toolbar);
    this._textEditToolbar = toolbar;

    // Suivi continu de la sélection dans l'overlay
    let savedRange = null;
    const onSelectionChange = () => {
      const s = window.getSelection();
      if (s.rangeCount > 0) {
        const r = s.getRangeAt(0);
        if (contentBlock.contains(r.startContainer) && contentBlock.contains(r.endContainer)) {
          savedRange = r.cloneRange();

          // Met à jour l'affichage de la taille dans la toolbar :
          // - une seule taille → l'afficher
          // - plusieurs tailles → vide
          if (!r.collapsed) {
            const szInput = toolbar.querySelector('[data-cmd="size"]');
            const szPreset = toolbar.querySelector('[data-cmd="size-preset"]');
            if (szInput && document.activeElement !== szInput) {
              const sizes = new Set();
              const walker = document.createTreeWalker(contentBlock, NodeFilter.SHOW_TEXT, null);
              let n;
              while ((n = walker.nextNode())) {
                if (r.intersectsNode(n) && n.nodeValue && n.nodeValue.trim().length > 0) {
                  const cs = getComputedStyle(n.parentElement);
                  sizes.add(Math.round(parseFloat(cs.fontSize)));
                }
              }
              if (sizes.size === 1) {
                szInput.value = [...sizes][0];
                if (szPreset) szPreset.value = '';
              } else if (sizes.size > 1) {
                szInput.value = '';
                if (szPreset) szPreset.value = '';
              }
            }
          }
        }
      }
    };
    document.addEventListener('selectionchange', onSelectionChange);
    this._textEditSelectionHandler = onSelectionChange;

    const restoreSelection = () => {
      if (!savedRange) return;
      const s = window.getSelection();
      s.removeAllRanges();
      s.addRange(savedRange);
    };

    // Active les styles via CSS (spans) plutôt que balises obsolètes
    try { document.execCommand('styleWithCSS', false, true); } catch (e) {}

    // B / I / U — preventDefault sur mousedown pour garder le focus
    ['bold', 'italic', 'underline'].forEach(cmd => {
      const btn = toolbar.querySelector(`[data-cmd="${cmd}"]`);
      btn.addEventListener('mousedown', (e) => {
        e.preventDefault();
        restoreSelection();
        contentBlock.focus();
        try { document.execCommand('styleWithCSS', false, true); } catch (e2) {}
        document.execCommand(cmd);
      });
    });

    // Couleur
    const colorInput = toolbar.querySelector('[data-cmd="color"]');
    colorInput.addEventListener('mousedown', (e) => {
      // On garde la sélection, on laisse le picker s'ouvrir
      e.stopPropagation();
    });
    colorInput.addEventListener('input', () => {
      restoreSelection();
      contentBlock.focus();
      try { document.execCommand('styleWithCSS', false, true); } catch (e) {}
      document.execCommand('foreColor', false, colorInput.value);
    });

    // Police
    const fontSelect = toolbar.querySelector('[data-cmd="font"]');
    fontSelect.addEventListener('mousedown', (e) => {
      e.stopPropagation();
    });
    fontSelect.addEventListener('change', () => {
      restoreSelection();
      contentBlock.focus();
      try { document.execCommand('styleWithCSS', false, true); } catch (e) {}
      document.execCommand('fontName', false, fontSelect.value);
    });

    // Taille : input number + menu de valeurs prédéfinies.
    // Applique la taille à la SÉLECTION uniquement via Range.extractContents
    // (l'ancienne méthode execCommand('fontSize') englobait parfois tout le bloc).
    const sizeInput = toolbar.querySelector('[data-cmd="size"]');
    const sizePreset = toolbar.querySelector('[data-cmd="size-preset"]');

    const applySize = (px) => {
      if (!savedRange) return;
      px = Math.max(5, Math.min(200, px));

      // Focus sur contentBlock puis restauration explicite de la sélection
      contentBlock.focus();
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(savedRange);

      const range = sel.getRangeAt(0);
      if (range.collapsed) return;

      // Cas 1 : la sélection est entièrement dans un seul <span> qui a déjà
      // un fontSize → on met juste à jour ce span (évite d'empiler les spans).
      let spanEl = null;
      let node = range.startContainer;
      while (node && node !== contentBlock) {
        if (node.nodeType === 1 && node.tagName === 'SPAN' && node.style && node.style.fontSize) {
          spanEl = node;
          break;
        }
        node = node.parentNode;
      }
      if (spanEl) {
        let endNode = range.endContainer;
        let sameSpan = false;
        while (endNode && endNode !== contentBlock) {
          if (endNode === spanEl) { sameSpan = true; break; }
          endNode = endNode.parentNode;
        }
        if (sameSpan) {
          spanEl.style.fontSize = px + 'px';
          return;
        }
      }

      // Cas 2 : on extrait la sélection et on l'enveloppe dans un nouveau <span>.
      // extractContents() respecte la sélection exacte (partielle dans un nœud
      // texte → seul le fragment sélectionné est extrait), contrairement à
      // execCommand('fontSize') qui peut englober tout le bloc parent.
      const fragment = range.extractContents();
      const wrapper = document.createElement('span');
      wrapper.style.fontSize = px + 'px';
      wrapper.appendChild(fragment);
      range.insertNode(wrapper);

      // Resélectionne le contenu du wrapper pour permettre d'enchaîner les styles
      const newRange = document.createRange();
      newRange.selectNodeContents(wrapper);
      sel.removeAllRanges();
      sel.addRange(newRange);
      savedRange = newRange.cloneRange();
    };

    sizeInput.addEventListener('mousedown', (e) => e.stopPropagation());
    if (sizePreset) sizePreset.addEventListener('mousedown', (e) => e.stopPropagation());

    sizeInput.addEventListener('change', () => {
      const px = +sizeInput.value;
      if (!isNaN(px) && px >= 5) {
        applySize(px);
        if (sizePreset) sizePreset.value = '';
      }
    });

    if (sizePreset) {
      sizePreset.addEventListener('change', () => {
        const px = +sizePreset.value;
        if (!isNaN(px) && px > 0) {
          sizeInput.value = px;
          applySize(px);
        }
        // Reset pour pouvoir re-sélectionner la même valeur plus tard
        sizePreset.value = '';
      });
    }

    // --- Interlignage (temps réel, modifie obj.textStyle) ---
    const lhToolbar = toolbar.querySelector('[data-cmd="line-height"]');
    if (lhToolbar) {
      lhToolbar.addEventListener('input', () => {
        const v = parseFloat(lhToolbar.value);
        obj.textStyle.lineHeight = v;
        contentBlock.style.lineHeight = v;
      });
    }

    // --- Espacement des lettres (temps réel) ---
    const lsToolbar = toolbar.querySelector('[data-cmd="letter-spacing"]');
    if (lsToolbar) {
      lsToolbar.addEventListener('input', () => {
        const v = parseFloat(lsToolbar.value);
        obj.textStyle.letterSpacing = v;
        // L'overlay est en px écran : on multiplie par l'échelle
        // pour que l'espacement paraisse proportionnel.
        contentBlock.style.letterSpacing = (v * Math.min(scaleX, scaleY)) + 'px';
      });
    }

    // --- Commit / cancel ---
    const commit = () => {
      if (!this._textEditActive) return;
      this._textEditActive = false;

      const cb = this._textEditContentBlock;
      if (!cb) {
        this._endTextEdit();
        this.render(this.store.getState());
        return;
      }

      // Normalisation : les retours à la ligne (Entrée) sont créés par
      // le navigateur en <div> ou <p>. On les convertit en <br> pour
      // un rendu uniforme au réaffichage.
      const cloned = cb.cloneNode(true);
      cloned.querySelectorAll('div, p').forEach(el => {
        if (!el.parentNode) return;
        const hasText = (el.textContent || '').trim().length > 0 || el.querySelector('*');
        if (hasText) {
          const hasPrev = el.previousSibling;
          if (hasPrev) {
            const br = document.createElement('br');
            el.parentNode.insertBefore(br, el);
          }
          while (el.firstChild) el.parentNode.insertBefore(el.firstChild, el);
          el.remove();
        } else {
          const br = document.createElement('br');
          el.parentNode.replaceChild(br, el);
        }
      });

      // Conversion des fontSize inline : px écran → px page.
      // Les spans de l'overlay ont leur taille en px écran (multipliée
      // par l'échelle d'édition). Dans le SVG hors édition, ils sont
      // rendus en px page. On divise donc par min(scaleX, scaleY).
      const editScale = Math.min(scaleX, scaleY) || 1;
      cloned.querySelectorAll('span[style*="font-size"]').forEach(sp => {
        const v = parseFloat(sp.style.fontSize);
        if (!isNaN(v)) {
          sp.style.fontSize = (v / editScale) + 'px';
        }
      });

      // Mesure de la largeur minimale (mot le plus long).
      // On relit obj.textStyle (et pas ts qui est une référence figée
      // au moment de l'ouverture) car les sliders interlignage /
      // espacement peuvent l'avoir modifié pendant l'édition.
      const tsCommit = obj.textStyle || ts;
      const measureBaseCss = `
        position: fixed;
        left: -99999px;
        top: 0;
        padding: 10px;
        box-sizing: border-box;
        font-family: ${tsCommit.fontFamily}, sans-serif;
        font-size: ${tsCommit.fontSize}px;
        font-weight: ${tsCommit.bold ? '700' : '400'};
        font-style: ${tsCommit.italic ? 'italic' : 'normal'};
        text-decoration: ${tsCommit.underline ? 'underline' : 'none'};
        line-height: ${tsCommit.lineHeight ?? 1.25};
        letter-spacing: ${tsCommit.letterSpacing ?? 0}px;
      `;
      const plainText = (typeof cb.innerText === 'string' && cb.innerText.length > 0)
        ? cb.innerText : (cb.textContent || '');
      const words = plainText.split(/\s+/).filter(w => w.length > 0);
      let longestWordPx = 0;
      for (const w of words) {
        const m = document.createElement('div');
        m.style.cssText = measureBaseCss + 'display:inline-block;white-space:pre;';
        m.textContent = w;
        document.body.appendChild(m);
        longestWordPx = Math.max(longestWordPx, m.offsetWidth);
        m.remove();
      }
      const minW = Math.max(40, Math.ceil(longestWordPx + 20));
      const finalW = Math.max(minW, obj.w);

      // Mesure de la hauteur avec wrapping à cette largeur.
      const measureH = document.createElement('div');
      measureH.style.cssText = measureBaseCss + `
        width: ${finalW}px;
        white-space: pre-wrap;
        overflow-wrap: anywhere;
        word-break: break-word;
      `;
      measureH.innerHTML = cloned.innerHTML || 'M';
      document.body.appendChild(measureH);
      const naturalH = measureH.offsetHeight;
      measureH.remove();

      const finalH = Math.max(40, Math.ceil(naturalH + 4));

      // Ajustement de x pour préserver le centrage (ou droite) visuel.
      if (finalW !== obj.w) {
        const align = ts.align || 'center';
        if (align === 'center') {
          obj.x = Math.round(obj.x + (obj.w - finalW) / 2);
        } else if (align === 'right') {
          obj.x = Math.round(obj.x + (obj.w - finalW));
        }
      }

      const newHtml = cloned.innerHTML;
      const newPlain = plainText;

      this._pushHistory();
      this.store.update(() => {
        obj.w = finalW;
        obj.h = finalH;
        obj.textHtml = newHtml;
        obj.text = newPlain;
        const cc = this.store.getCase(this.currentCaseId);
        if (cc) cc.modified = true;
      });

      this._endTextEdit();
      this.render(this.store.getState());
    };

    const cancel = () => {
      if (!this._textEditActive) return;
      this._textEditActive = false;
      // Restaure le textStyle d'origine si les sliders de la toolbar
      // ont été bougés pendant l'édition. Les champs sont plats, donc
      // une copie shallow suffit.
      if (originalTextStyleSnapshot) {
        obj.textStyle = { ...originalTextStyleSnapshot };
      }
      this._endTextEdit();
    };

      // Commit uniquement sur clic en dehors de l'overlay ET de la toolbar.
    // On écoute en phase de CAPTURE (3e argument = true) et on stoppe
    // la propagation : sinon, cliquer sur un objet derrière (image, forme)
    // le sélectionne ET le commit ferme l'éditeur dans le désordre.
    const onDocMouseDown = (ev) => {
      if (!this._textEditActive) return;
      if (toolbar.contains(ev.target)) return;
      if (overlay.contains(ev.target)) return;
      ev.stopPropagation();
      ev.preventDefault();
      commit();
    };
    document.addEventListener('mousedown', onDocMouseDown, true);
    this._textEditMouseDownHandler = onDocMouseDown;

    overlay.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        cancel();
      }
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        overlay.blur();
      }
    });

    this._textEditCommit = commit;
  },

  _endTextEdit() {
    if (this._textEditOverlay) {
      this._textEditOverlay.remove();
      this._textEditOverlay = null;
    }
    this._textEditContentBlock = null;
    if (this._textEditToolbar) {
      this._textEditToolbar.remove();
      this._textEditToolbar = null;
    }
    if (this._textEditSelectionHandler) {
      document.removeEventListener('selectionchange', this._textEditSelectionHandler);
      this._textEditSelectionHandler = null;
    }
    if (this._textEditMouseDownHandler) {
      document.removeEventListener('mousedown', this._textEditMouseDownHandler, true);
      this._textEditMouseDownHandler = null;
    }
    this._textEditCommit = null;
  },

    // ----------------------------------------------------------
  // Édition du texte d'une bulle (double-clic)
  // ----------------------------------------------------------
  startBubbleTextEdit(objId) {
    const found = this._findObject(objId);
    if (!found) return;
    const obj = found.obj;
    if (obj.type !== 'bubble') return;

    if (this._bubbleEditActive) {
      this._endBubbleTextEdit();
    }
    this._bubbleEditActive = true;

    const rect = this.svgEl.getBoundingClientRect();
    const c = this.store.getCase(this.currentCaseId);
    if (!c) return;
    const scaleX = rect.width / c.w;
    const scaleY = rect.height / c.h;

    const overlay = document.createElement('div');
    overlay.contentEditable = 'true';
    overlay.className = 'comp-bubble-text-edit';

    const ts = obj.textStyle || {
      fontFamily: 'system-ui', fontSize: 16, color: '#1e1e2e',
      bold: false, italic: false, underline: false, align: 'center'
    };

    const overlayLeft = rect.left + obj.x * scaleX;
    const overlayTop = rect.top + obj.y * scaleY;
    const overlayWidth = obj.w * scaleX;
    const overlayHeight = obj.h * scaleY;

    overlay.style.cssText = `
      position: fixed;
      left: ${overlayLeft}px;
      top: ${overlayTop}px;
      width: ${overlayWidth}px;
      height: ${overlayHeight}px;
      padding: ${Math.round(Math.min(obj.w * scaleX, obj.h * scaleY) * 0.18)}px;
      box-sizing: border-box;
      border: 2px dashed #3b82f6;
      background: rgba(255, 255, 255, 0.95);
      color: ${ts.color};
      font-family: ${ts.fontFamily}, sans-serif;
      font-size: ${ts.fontSize * Math.min(scaleX, scaleY)}px;
      font-weight: ${ts.bold ? '700' : '400'};
      font-style: ${ts.italic ? 'italic' : 'normal'};
      text-decoration: ${ts.underline ? 'underline' : 'none'};
      text-align: ${ts.align};
      resize: none;
      outline: none;
      z-index: 9999;
      line-height: ${ts.lineHeight ?? 1.25};
      letter-spacing: ${(ts.letterSpacing ?? 0) * Math.min(scaleX, scaleY)}px;
      overflow-wrap: anywhere;
      word-break: break-word;
      white-space: pre-wrap;
      overflow: auto;
      display: flex;
      flex-direction: column;
      justify-content: center;
      align-items: stretch;
    `;
    if (obj.textHtml && obj.textHtml.trim()) {
      overlay.innerHTML = obj.textHtml;
    } else if (obj.text && obj.text.trim()) {
      overlay.textContent = obj.text;
    }

    document.body.appendChild(overlay);
    this._bubbleEditOverlay = overlay;

    overlay.focus();

    const range = document.createRange();
    range.selectNodeContents(overlay);
    range.collapse(false);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);

    // --- Barre de styles flottante ---
    const toolbar = document.createElement('div');
    toolbar.className = 'comp-text-toolbar';
    const toolbarTop = (overlayTop + overlayHeight + 6 > window.innerHeight - 50)
      ? Math.max(4, overlayTop - 46)
      : overlayTop + overlayHeight + 6;
    toolbar.style.cssText = `
      position: fixed;
      left: ${overlayLeft}px;
      top: ${toolbarTop}px;
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 6px 8px;
      background: #ffffff;
      border: 1px solid #dcdce0;
      border-radius: 6px;
      box-shadow: 0 2px 8px rgba(0,0,0,0.12);
      z-index: 10000;
      font-family: system-ui, sans-serif;
      font-size: 12px;
      color: #1e1e2e;
      white-space: nowrap;
    `;
    toolbar.innerHTML = `
      <select data-cmd="font" style="padding:3px 4px;font-size:12px;border:1px solid #dcdce0;border-radius:4px;">
        ${buildFontOptionsHTML(ts.fontFamily || 'system-ui')}
      </select>
      <input type="range" data-cmd="size" min="5" max="70" step="1" value="16" style="width:80px;">
      <span data-cmd="size-val" style="min-width:20px;text-align:center;">16</span>
      <input type="color" data-cmd="color" value="#1e1e2e" style="width:28px;height:24px;padding:0;border:1px solid #dcdce0;border-radius:4px;cursor:pointer;">
      <button data-cmd="bold" style="width:26px;height:26px;border:1px solid #dcdce0;border-radius:4px;background:#f0f0f3;cursor:pointer;font-weight:700;">B</button>
      <button data-cmd="italic" style="width:26px;height:26px;border:1px solid #dcdce0;border-radius:4px;background:#f0f0f3;cursor:pointer;font-style:italic;">I</button>
      <button data-cmd="underline" style="width:26px;height:26px;border:1px solid #dcdce0;border-radius:4px;background:#f0f0f3;cursor:pointer;text-decoration:underline;">U</button>
    `;
    document.body.appendChild(toolbar);
    this._bubbleEditToolbar = toolbar;

    // Suivi continu de la sélection dans l'overlay
    let savedRange = null;
    const onSelectionChange = () => {
      const s = window.getSelection();
      if (s.rangeCount > 0) {
        const r = s.getRangeAt(0);
        if (contentBlock.contains(r.startContainer) && contentBlock.contains(r.endContainer)) {
          savedRange = r.cloneRange();
        }
      }
    };
    document.addEventListener('selectionchange', onSelectionChange);
    this._bubbleEditSelectionHandler = onSelectionChange;

    const restoreSelection = () => {
      if (!savedRange) return;
      const s = window.getSelection();
      s.removeAllRanges();
      s.addRange(savedRange);
    };

    try { document.execCommand('styleWithCSS', false, true); } catch (e) {}

    ['bold', 'italic', 'underline'].forEach(cmd => {
      const btn = toolbar.querySelector(`[data-cmd="${cmd}"]`);
      btn.addEventListener('mousedown', (e) => {
        e.preventDefault();
        restoreSelection();
        overlay.focus();
        try { document.execCommand('styleWithCSS', false, true); } catch (e2) {}
        document.execCommand(cmd);
      });
    });

    const colorInput = toolbar.querySelector('[data-cmd="color"]');
    colorInput.addEventListener('mousedown', (e) => { e.stopPropagation(); });
    colorInput.addEventListener('input', () => {
      restoreSelection();
      overlay.focus();
      try { document.execCommand('styleWithCSS', false, true); } catch (e) {}
      document.execCommand('foreColor', false, colorInput.value);
    });

    const fontSelect = toolbar.querySelector('[data-cmd="font"]');
    fontSelect.addEventListener('mousedown', (e) => { e.stopPropagation(); });
    fontSelect.addEventListener('change', () => {
      restoreSelection();
      overlay.focus();
      try { document.execCommand('styleWithCSS', false, true); } catch (e) {}
      document.execCommand('fontName', false, fontSelect.value);
    });

    const sizeInput = toolbar.querySelector('[data-cmd="size"]');
    const sizeVal = toolbar.querySelector('[data-cmd="size-val"]');
    sizeInput.addEventListener('mousedown', (e) => { e.stopPropagation(); });

    const applySize = (px) => {
      if (!savedRange) return;
      let spanEl = null;
      let node = savedRange.startContainer;
      while (node && node !== overlay) {
        if (node.nodeType === 1 && node.tagName === 'SPAN' && node.style && node.style.fontSize) {
          spanEl = node;
          break;
        }
        node = node.parentNode;
      }
      if (spanEl) {
        let endNode = savedRange.endContainer;
        let sameSpan = false;
        while (endNode && endNode !== overlay) {
          if (endNode === spanEl) { sameSpan = true; break; }
          endNode = endNode.parentNode;
        }
        if (sameSpan) {
          spanEl.style.fontSize = px + 'px';
          overlay.focus();
          restoreSelection();
          return;
        }
      }
      restoreSelection();
      overlay.focus();
      try { document.execCommand('styleWithCSS', false, false); } catch (e) {}
      document.execCommand('fontSize', false, '7');
      overlay.querySelectorAll('font[size="7"]').forEach(font => {
        const span = document.createElement('span');
        span.style.fontSize = px + 'px';
        while (font.firstChild) span.appendChild(font.firstChild);
        font.replaceWith(span);
        try {
          const r = document.createRange();
          r.selectNodeContents(span);
          savedRange = r.cloneRange();
        } catch (e) {}
      });
      try { document.execCommand('styleWithCSS', false, true); } catch (e) {}
      overlay.focus();
      restoreSelection();
    };

    sizeInput.addEventListener('input', () => {
      sizeVal.textContent = sizeInput.value;
    });
    sizeInput.addEventListener('change', () => {
      applySize(+sizeInput.value);
    });

    // --- Commit / cancel ---
    const commit = () => {
      if (!this._bubbleEditActive) return;
      this._bubbleEditActive = false;

      const newHtml = overlay.innerHTML;
      const newPlain = overlay.textContent || '';

      this._pushHistory();
      this.store.update(() => {
        obj.textHtml = newHtml;
        obj.text = newPlain;
        const cc = this.store.getCase(this.currentCaseId);
        if (cc) cc.modified = true;
      });

      this._endBubbleTextEdit();
      this.render(this.store.getState());
    };

    const cancel = () => {
      if (!this._bubbleEditActive) return;
      this._bubbleEditActive = false;
      this._endBubbleTextEdit();
    };

    // Commit uniquement sur clic en dehors de l'overlay ET de la toolbar.
    // Écoute en phase de CAPTURE + stopPropagation, comme pour le texte libre.
    const onDocMouseDown = (ev) => {
      if (!this._bubbleEditActive) return;
      if (toolbar.contains(ev.target)) return;
      if (overlay.contains(ev.target)) return;
      ev.stopPropagation();
      ev.preventDefault();
      commit();
    };
    document.addEventListener('mousedown', onDocMouseDown, true);
    this._bubbleEditMouseDownHandler = onDocMouseDown;

    overlay.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        cancel();
      }
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        overlay.blur();
      }
    });

    this._bubbleEditCommit = commit;
  },

  _endBubbleTextEdit() {
    if (this._bubbleEditOverlay) {
      this._bubbleEditOverlay.remove();
      this._bubbleEditOverlay = null;
    }
    if (this._bubbleEditToolbar) {
      this._bubbleEditToolbar.remove();
      this._bubbleEditToolbar = null;
    }
    if (this._bubbleEditSelectionHandler) {
      document.removeEventListener('selectionchange', this._bubbleEditSelectionHandler);
      this._bubbleEditSelectionHandler = null;
    }
    if (this._bubbleEditMouseDownHandler) {
      document.removeEventListener('mousedown', this._bubbleEditMouseDownHandler, true);
      this._bubbleEditMouseDownHandler = null;
    }
    this._bubbleEditCommit = null;
  },
  // ----------------------------------------------------------
  // Création d'un objet texte vide (outil "T" dans la section Bulles)
  // ----------------------------------------------------------
  createTextObject() {
    const c = this.store.getCase(this.currentCaseId);
    if (!c) return;
    const layer = c.layers.find(l => l.id === this.currentLayerId);
    if (!layer) return;
    const w = 200;
    const h = 60;
    const x = Math.round((c.w - w) / 2);
    const y = Math.round((c.h - h) / 2);

    const obj = {
      id: crypto.randomUUID(),
      type: 'text',
      x, y, w, h,
      rotation: 0,
      opacity: 1,
      text: '',
      textHtml: '',
      textStyle: {
        fontFamily: 'system-ui',
        fontSize: 24,
        color: '#1e1e2e',
        bold: false,
        italic: false,
        underline: false,
        align: 'center',
        lineHeight: 1.25,
        letterSpacing: 0
      }
    };

    this._pushHistory();
    this.store.update(() => {
      layer.objects.push(obj);
      c.modified = true;
    });
    this.selectedObjectId = obj.id;
    this._activateSelectTool();
    this.render(this.store.getState());
  },

  // ----------------------------------------------------------
  // Création d'une émanata (symbole BD) dans la case
  // ----------------------------------------------------------
  createEmanata(emanataId) {
    const c = this.store.getCase(this.currentCaseId);
    if (!c) return;
    const layer = c.layers.find(l => l.id === this.currentLayerId);
    if (!layer) return;

    const def = EMANATAS.find(e => e.id === emanataId);
    if (!def) return;

    // Calcule la taille en respectant le ratio du viewBox
    // (sinon on écrase la forme, ce qui crée un décalage visuel
    //  entre le remplissage et le trait, et décale le cadre)
    const vb = def.viewBox.split(/\s+/).map(Number);
    const vbW = vb[2] || 100;
    const vbH = vb[3] || 100;
    const ratio = vbW / vbH;

    const maxSize = 120;
    let w, h;
    if (ratio >= 1) {
      w = maxSize;
      h = Math.round(maxSize / ratio);
    } else {
      h = maxSize;
      w = Math.round(maxSize * ratio);
    }

    const x = Math.round((c.w - w) / 2);
    const y = Math.round((c.h - h) / 2);

    const obj = {
      id: crypto.randomUUID(),
      type: 'emanata',
      emanataId,
      x, y, w, h,
      rotation: 0,
      opacity: 1,
      strokeColor: def.defaultStroke || '#414547',
      fillColor: def.defaultFill || '#87d6cd',
      fillTransparent: false,
      lineWidth: 2,
      visible: true
    };

    this._pushHistory();
    this.store.update(() => {
      layer.objects.push(obj);
      c.modified = true;
    });
    this.selectedObjectId = obj.id;
    this._activateSelectTool();
    this.render(this.store.getState());
  },

  // ----------------------------------------------------------
  // Création d'une bulle (étape 1 : ovale vide)
  // ----------------------------------------------------------
  createBubble(shape = 'oval') {
    const c = this.store.getCase(this.currentCaseId);
    if (!c) return;
    const layer = c.layers.find(l => l.id === this.currentLayerId);
    if (!layer) return;

    // Taille par défaut, centrée dans la case
    const w = 150;
    const h = 100;
    const x = Math.round((c.w - w) / 2);
    const y = Math.round((c.h - h) / 2);

    const obj = {
      id: crypto.randomUUID(),
      type: 'bubble',
      shape,        // 'oval', 'rect' ou 'thought'
      x, y, w, h,
      rotation: 0,
      opacity: 1,
      radius: 0,    // arrondi des coins (rect uniquement)
      bumps: 10,    // nombre de bosses (thought uniquement)
      bumpDepth: 0.25, // profondeur relative des bosses (thought)
      lineWidth: 2,         // épaisseur du trait
      lineStyle: 'solid',   // 'solid' | 'double' | 'dashed' | 'dotted' | 'brush
      strokeColor: '#1e1e2e',  // couleur du trait
      fillColor: '#ffffff',    // couleur de fond
      fillTransparent: false,  // fond transparent
      tailDotScale: 1,      // échelle des points de la queue
      text: '',
      textHtml: '',
      textStyle: {
        fontFamily: 'system-ui',
        fontSize: 16,
        color: '#1e1e2e',
        bold: false,
        italic: false,
        underline: false,
        align: 'center'
      },
            starCount: 10,       // nombre de piquants (star uniquement)
      starDepth: 0.5,      // profondeur des piquants (star uniquement)
      starJitter: 0.3,     // irrégularité des longueurs de piquants (star uniquement)
      tail: null
    };

    this._pushHistory();
    this.store.update(() => {
      layer.objects.push(obj);
      c.modified = true;
    });
    this.selectedObjectId = obj.id;
    this._activateSelectTool();
    this.render(this.store.getState());
  },

  // ----------------------------------------------------------
  // Construit le "d" d'une forme
  // ----------------------------------------------------------
   _buildShapePath(kind, a, b, radius, arc) {
    if (kind === 'line') {
      return `M ${a.x},${a.y} L ${b.x},${b.y}`;
    }
    if (kind === 'rect') {
      const x = Math.min(a.x, b.x);
      const y = Math.min(a.y, b.y);
      const w = Math.abs(b.x - a.x);
      const h = Math.abs(b.y - a.y);
      const r = Math.min(radius || 0, w / 2, h / 2);
      if (r <= 0) {
        return `M ${x},${y} L ${x + w},${y} L ${x + w},${y + h} L ${x},${y + h} Z`;
      }
      return `M ${x + r},${y} L ${x + w - r},${y} A ${r},${r} 0 0 1 ${x + w},${y + r} L ${x + w},${y + h - r} A ${r},${r} 0 0 1 ${x + w - r},${y + h} L ${x + r},${y + h} A ${r},${r} 0 0 1 ${x},${y + h - r} L ${x},${y + r} A ${r},${r} 0 0 1 ${x + r},${y} Z`;
    }
    if (kind === 'ellipse') {
      const cx = (a.x + b.x) / 2;
      const cy = (a.y + b.y) / 2;
      const rx = Math.abs(b.x - a.x) / 2;
      const ry = Math.abs(b.y - a.y) / 2;

      // Si un arc est défini, on trace uniquement la portion demandée
      if (arc && typeof arc.startAngle === 'number' && typeof arc.endAngle === 'number') {
        const startRad = (arc.startAngle * Math.PI) / 180;
        const endRad = (arc.endAngle * Math.PI) / 180;

        // Coordonnées absolues des deux extrémités de l'arc
        const sx = cx + Math.cos(startRad) * rx;
        const sy = cy + Math.sin(startRad) * ry;
        const ex = cx + Math.cos(endRad) * rx;
        const ey = cy + Math.sin(endRad) * ry;

        // Delta angulaire normalisé (0 à 360)
        let delta = arc.endAngle - arc.startAngle;
        while (delta < 0) delta += 360;
        while (delta >= 360) delta -= 360;

        // largeArcFlag = 1 si l'arc fait plus de 180°
        const largeArc = delta > 180 ? 1 : 0;

        // Cas particulier : arc de 360° (rien à faire, on retombe sur l'ellipse complète)
        if (delta === 0 || delta >= 359.999) {
          return `M ${cx - rx},${cy} A ${rx},${ry} 0 1 0 ${cx + rx},${cy} A ${rx},${ry} 0 1 0 ${cx - rx},${cy} Z`;
        }

        // Trace l'arc
        let d = `M ${sx},${sy} A ${rx},${ry} 0 ${largeArc} 1 ${ex},${ey}`;

        // Si closeSector, on referme via un segment droit entre les extrémités
        if (arc.closeSector) {
          d += ' Z';
        }

        return d;
      }

      // Sinon : ellipse complète (comportement d'origine)
      return `M ${cx - rx},${cy} A ${rx},${ry} 0 1 0 ${cx + rx},${cy} A ${rx},${ry} 0 1 0 ${cx - rx},${cy} Z`;
    }
    return '';
  },
   // ----------------------------------------------------------
  // Construit le path d'une bulle libre AVEC sa queue
  // (contour polygonal continu, puis tip, puis fermeture).
  // ----------------------------------------------------------
  _buildFreeBubbleWithTail(obj, q1, q2, tip) {
    const pts = obj.freePoints;
    if (!pts || pts.length < 3) return '';

    // Adoucissement comme pour _buildFreePath
    const rawSmooth = Math.max(20, Math.min(200, obj.freeSmoothness ?? 50));
    const t = (rawSmooth - 20) / 180;

    // Dénormalisation
    let abs = pts.map(p => ({ x: p.x * obj.w, y: p.y * obj.h }));

    // Pré-lissage : moyennage glissant (comme dans _buildFreePath)
    const passes = Math.round(t * 6);
    for (let pass = 0; pass < passes; pass++) {
      const s = [abs[0]];
      for (let i = 1; i < abs.length - 1; i++) {
        s.push({
          x: (abs[i - 1].x + abs[i].x * 2 + abs[i + 1].x) / 4,
          y: (abs[i - 1].y + abs[i].y * 2 + abs[i + 1].y) / 4
        });
      }
      s.push(abs[abs.length - 1]);
      abs = s;
    }

    // Trouve sur quel segment est q1 et q2, et à quel paramètre t
    const findSegment = (p) => {
      let best = { idx: 0, t: 0, dist: Infinity };
      for (let i = 0; i < abs.length; i++) {
        const a = abs[i];
        const b = abs[(i + 1) % abs.length];
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const len2 = dx * dx + dy * dy || 1;
        let tt = ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2;
        tt = Math.max(0, Math.min(1, tt));
        const px = a.x + tt * dx;
        const py = a.y + tt * dy;
        const d = Math.hypot(p.x - px, p.y - py);
        if (d < best.dist) {
          best = { idx: i, t: tt, dist: d };
        }
      }
      return best;
    };

    const seg1 = findSegment(q1);
    const seg2 = findSegment(q2);

    // Détermine le sens horaire de parcours (grand tour, comme pour le rect)
    const segCount = abs.length;
    const pos1 = seg1.idx + seg1.t;
    const pos2 = seg2.idx + seg2.t;
    const spanDirect = ((pos2 - pos1) % segCount + segCount) % segCount;
    const spanInverse = ((pos1 - pos2) % segCount + segCount) % segCount;

    let startPt, endPt, startPos, endPos;
    if (spanDirect >= spanInverse) {
      startPt = q1; endPt = q2; startPos = pos1; endPos = pos2;
    } else {
      startPt = q2; endPt = q1; startPos = pos2; endPos = pos1;
    }

    // Construit le path : parcourt le contour de startPos à endPos,
    // puis va au tip, puis ferme.

    let d = `M ${startPt.x},${startPt.y}`;

    // Parcourt les segments à partir du segment de startPos+1
    const startIdx = Math.floor(startPos);
    const endIdx = Math.floor(endPos);
    const totalSpan = ((endPos - startPos) % segCount + segCount) % segCount;
    const sameSeg = (startIdx === endIdx);

    let i = (startIdx + 1) % segCount;
    let count = 0;
    while (true) {
      const seg = abs[i];
      // On va à la fin du segment
      d += ` L ${seg.x},${seg.y}`;

      if (i === endIdx && !sameSeg) break;
      if (sameSeg && i === startIdx) break;

      i = (i + 1) % segCount;
      count++;
      if (count > segCount + 1) break;
    }

    d += ` L ${endPt.x},${endPt.y}`;
    d += ` L ${tip.x},${tip.y}`;
    d += ' Z';
    return d;
  }, 
   // ----------------------------------------------------------
  // Construit le "d" d'une bulle libre (contour fermé et adouci)
  // ----------------------------------------------------------
  _buildFreePath(obj) {
    const pts = obj.freePoints;
    if (!pts || pts.length < 3) return '';

    // L'adoucissement va de 20 à 200. On le normalise :
    //   20 → t = 0   (tracé brut)
    //   50 → t ≈ 0.3 (lissage moyen, valeur par défaut)
    //   200 → t = 1  (lissage maximum)
    const rawSmooth = Math.max(20, Math.min(200, obj.freeSmoothness ?? 50));
    const t = (rawSmooth - 20) / 180;

    // 1. Dénormalisation (0..1 → 0..w, 0..h)
    let abs = pts.map(p => ({ x: p.x * obj.w, y: p.y * obj.h }));

    // 2. Fermeture : on ajoute le premier point à la fin
    abs.push({ x: abs[0].x, y: abs[0].y });

    // 3. Pré-lissage : moyennage glissant (passes proportionnelles au smoothness)
    const passes = Math.round(t * 6);
    for (let pass = 0; pass < passes; pass++) {
      const s = [abs[0]];
      for (let i = 1; i < abs.length - 1; i++) {
        s.push({
          x: (abs[i - 1].x + abs[i].x * 2 + abs[i + 1].x) / 4,
          y: (abs[i - 1].y + abs[i].y * 2 + abs[i + 1].y) / 4
        });
      }
      s.push(abs[abs.length - 1]);
      abs = s;
    }

    // 4. Tracé : courbes de Bézier quadratiques passant par les milieux
    if (abs.length < 3) return '';
    let d = `M ${abs[0].x},${abs[0].y}`;
    for (let i = 1; i < abs.length - 1; i++) {
      const midX = (abs[i].x + abs[i + 1].x) / 2;
      const midY = (abs[i].y + abs[i + 1].y) / 2;
      d += ` Q ${abs[i].x},${abs[i].y} ${midX},${midY}`;
    }
    // On termine en revenant au premier point pour fermer
    d += ` L ${abs[abs.length - 1].x},${abs[abs.length - 1].y}`;
    d += ' Z';
    return d;
  },
    // ----------------------------------------------------------
  // Construit le "d" d'une bulle étoilée.
  // - starCount : nombre de piquants (4 à 20)
  // - starDepth : profondeur des creux (0.2 = piquants discrets, 0.8 = très longs)
  // - starJitter : irrégularité de la LONGUEUR des piquants (0 = tous égaux, 0.5 = très variés)
  // Les piquants sont régulièrement répartis (pas de jitter d'angle).
  // PRNG déterministe seedé par obj.id : même bulle = mêmes piquants.
  // ----------------------------------------------------------
  _buildStarPath(obj) {
    const cx = obj.w / 2;
    const cy = obj.h / 2;
    const rx = obj.w / 2;
    const ry = obj.h / 2;
    const N = Math.max(4, Math.min(20, obj.starCount || 10));
    const depth = Math.max(0.2, Math.min(0.8, obj.starDepth ?? 0.5));
    const jitter = Math.max(0, Math.min(0.5, obj.starJitter ?? 0.3));

    // PRNG déterministe (Mulberry32), seedé par l'id de l'objet
    const seedStr = String(obj.id || 'star');
    let seed = 0;
    for (let k = 0; k < seedStr.length; k++) {
      seed = (seed * 31 + seedStr.charCodeAt(k)) >>> 0;
    }
    const rand = () => {
      seed = (seed + 0x6D2B79F5) >>> 0;
      let t = seed;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };

    // 2N points : N piquants extérieurs + N creux intérieurs
    // - Angles : réguliers (i * 2π / (2N))
    // - Piquants : rayon variable (1 + (rand() - 0.5) * 2 * jitter)
    // - Creux : rayon fixe (1 - depth)
    const stepAngle = (Math.PI * 2) / (N * 2);
    const innerR = 1 - depth;

    const points = [];
    for (let i = 0; i < N * 2; i++) {
      const isTip = (i % 2 === 0);
      const angle = i * stepAngle - Math.PI / 2;

      let factor;
      if (isTip) {
        // Longueur du piquant : varie entre (1-jitter) et (1+jitter)
        factor = 1 + (rand() - 0.5) * 2 * jitter;
      } else {
        // Creux : fixe
        factor = innerR;
      }

      points.push({
        x: cx + Math.cos(angle) * rx * factor,
        y: cy + Math.sin(angle) * ry * factor
      });
    }

    // Tracé : polyligne fermée (lignes droites pour garder les pointes)
    let d = `M ${points[0].x},${points[0].y}`;
    for (let i = 1; i < points.length; i++) {
      d += ` L ${points[i].x},${points[i].y}`;
    }
    d += ' Z';
    return d;
  },
  // ----------------------------------------------------------
  // Construit le "d" d'une bulle pensée (nuage avec bosses).
  // Un seul chemin continu, avec de vrais arcs de cercle,
  // des hauteurs de bosses légèrement irrégulières et
  // un large-arc-flag correct pour ne pas "rétrécir" la bulle.
  // ----------------------------------------------------------
  _buildThoughtPath(obj) {
    const cx = obj.w / 2;
    const cy = obj.h / 2;
    const rx = obj.w / 2;
    const ry = obj.h / 2;
    const N = Math.max(4, obj.bumps || 10);
    const depth = Math.max(0.15, Math.min(0.6, obj.bumpDepth || 0.3));

    // --- PRNG déterministe (Mulberry32), seedée par l'id de l'objet ---
    // → même bulle = mêmes irrégularités à chaque rendu.
    //   Deux bulles différentes ont des bosses différentes.
    const seedStr = String(obj.id || 'thought');
    let seed = 0;
    for (let k = 0; k < seedStr.length; k++) {
      seed = (seed * 31 + seedStr.charCodeAt(k)) >>> 0;
    }
    const rand = () => {
      seed = (seed + 0x6D2B79F5) >>> 0;
      let t = seed;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };

    // Amplitudes de l'irrégularité (subtiles)
    const ANG_JITTER = 0.30;   // ± 30 % du pas angulaire
    const H_MIN = 0.80;        // bosse la plus basse : 80 % de h base
    const H_MAX = 1.15;        // bosse la plus haute : 115 % de h base

    const stepAngle = (Math.PI * 2) / N;
    const rIn = 1 - depth;

    // --- Creux (pointes intérieures), avec position angulaire et
    //     hauteur de bosse légèrement irrégulières ---
    const valleys = [];
    for (let i = 0; i < N; i++) {
      const baseAngle = i * stepAngle - Math.PI / 2;
      const jitter = (rand() - 0.5) * 2 * ANG_JITTER * stepAngle;
      const angle = baseAngle + jitter;
      const heightFactor = H_MIN + rand() * (H_MAX - H_MIN);
      valleys.push({
        x: cx + Math.cos(angle) * rx * rIn,
        y: cy + Math.sin(angle) * ry * rIn,
        heightFactor
      });
    }

    const avgR = (rx + ry) / 2;
    const baseH = avgR * depth;

    // --- Tracé : un arc de cercle par bosse, entre deux creux ---
    let d = `M ${valleys[0].x},${valleys[0].y}`;
    for (let i = 0; i < N; i++) {
      const a = valleys[i];
      const b = valleys[(i + 1) % N];
      const chord = Math.hypot(b.x - a.x, b.y - a.y);
      if (chord < 0.001) continue;

      const h = baseH * a.heightFactor;

      // Rayon de l'arc de cercle passant par a et b avec un bombement h
      // (au-dessus de la corde) : R = (h² + (chord/2)²) / (2h)
      const R = (h * h + (chord / 2) * (chord / 2)) / (2 * h);

      // Large-arc-flag : 1 si la bosse est plus profonde qu'un demi-cercle.
      // C'est ce qui évite l'effet "bulle toute petite" aux grandes profondeurs.
      const largeArc = h > chord / 2 ? 1 : 0;

      d += ` A ${R},${R} 0 ${largeArc} 1 ${b.x},${b.y}`;
    }
    d += ' Z';
    return d;
  },
// ----------------------------------------------------------
// Construit la liste des points (cercles) de la queue d'une
// bulle de pensée : petits près du tip, gros près du nuage.
// Coordonnées locales au <g> (qui est translaté de obj.x,obj.y).
// ----------------------------------------------------------
_buildThoughtDots(obj) {
  if (!obj.tail) return [];

  const cx = obj.w / 2;
  const cy = obj.h / 2;
  const rx = obj.w / 2;
  const ry = obj.h / 2;

  // Le tail est en coordonnées page ; le <g> est translaté de obj.x,obj.y
  const tipX = obj.tail.x - obj.x;
  const tipY = obj.tail.y - obj.y;

  const dx = tipX - cx;
  const dy = tipY - cy;
  const distToCenter = Math.hypot(dx, dy);
  if (distToCenter < 1) return [];

  const angle = Math.atan2(dy, dx);

  // Point de l'ellipse dans la direction de la queue
  const edgeX = cx + Math.cos(angle) * rx;
  const edgeY = cy + Math.sin(angle) * ry;
  const edgeDist = Math.hypot(edgeX - cx, edgeY - cy);

  // Queue à l'intérieur du nuage → rien à dessiner
  if (distToCenter <= edgeDist) return [];

  const exdx = edgeX - tipX;
  const exdy = edgeY - tipY;
  const exDist = Math.hypot(exdx, exdy);

  const baseSize = Math.min(obj.w, obj.h);
     const scale = Math.max(0.5, Math.min(2.5, obj.tailDotScale ?? 1));
    const rMin = Math.max(2, baseSize * 0.030 * scale);
    const rMax = Math.max(4, baseSize * 0.090 * scale);

  // Pas assez de place pour la suite de points
  if (exDist < rMax * 2.5) return [];

  // Vecteur unitaire du tip vers le nuage
  const ux = exdx / exDist;
  const uy = exdy / exDist;

  const N = Math.max(3, Math.min(6, obj.tailDots || 4));
  const startCenterDist = rMin;
  const endCenterDist = exDist - rMax;

  const dots = [];
  for (let i = 0; i < N; i++) {
    const t = N > 1 ? i / (N - 1) : 1;
    const r = rMin + (rMax - rMin) * t;
    const centerDist = startCenterDist + (endCenterDist - startCenterDist) * t;
    dots.push({
      x: tipX + ux * centerDist,
      y: tipY + uy * centerDist,
      r
    });
  }
  return dots;
},
  // ----------------------------------------------------------
  // Génère les points de départ pour le mode sculpture d'une bulle.
  // - ovale : 24 points régulièrement répartis sur l'ellipse
  // - rect  : 4 coins + 4 milieux de côté (8 points), ou plus si arrondi
  // - free  : les points de freePoints (dénormalisés)
  // - thought : non supporté (renvoie tableau vide)
  // ----------------------------------------------------------
  _initBubbleSculptPoints(obj) {
    const cx = obj.w / 2;
    const cy = obj.h / 2;
    const rx = obj.w / 2;
    const ry = obj.h / 2;

    if (obj.shape === 'oval') {
      const pts = [];
      const N = 24;
      for (let i = 0; i < N; i++) {
        const a = (i / N) * Math.PI * 2 - Math.PI / 2;
        pts.push({ x: cx + Math.cos(a) * rx, y: cy + Math.sin(a) * ry });
      }
      return pts;
    }

       if (obj.shape === 'rect') {
      const pts = [];
      const N = 12;  // points par côté (coins inclus dans un seul côté)

      // On parcourt le périmètre du rectangle DANS LE SENS HORAIRE.
      // Chaque côté inclut son point de départ (le coin) mais PAS
      // son point d'arrivée (le coin suivant), pour que chaque coin
      // soit ajouté une seule fois (au début du côté suivant).

      // Côté haut : de (0, 0) à (w, 0) — coin gauche inclus
      for (let i = 0; i < N; i++) {
        pts.push({ x: (obj.w * i) / N, y: 0 });
      }
      // Côté droit : de (w, 0) à (w, h) — coin haut-droit inclus
      for (let i = 0; i < N; i++) {
        pts.push({ x: obj.w, y: (obj.h * i) / N });
      }
      // Côté bas : de (w, h) à (0, h) — coin bas-droit inclus
      for (let i = 0; i < N; i++) {
        pts.push({ x: obj.w - (obj.w * i) / N, y: obj.h });
      }
      // Côté gauche : de (0, h) à (0, 0) — coin bas-gauche inclus
      for (let i = 0; i < N; i++) {
        pts.push({ x: 0, y: obj.h - (obj.h * i) / N });
      }

      return pts;
    }

    if (obj.shape === 'free') {
      // On prend les points de freePoints, dénormalisés
      return obj.freePoints.map(p => ({ x: p.x * obj.w, y: p.y * obj.h }));
    }

    return [];
  },
   // ----------------------------------------------------------
  // Construit le "d" d'une bulle sculptée AVEC sa queue.
  // Le contour polygonal de la bulle est parcouru depuis q1 jusqu'à q2,
  // puis on va au tip et on ferme.
  // ----------------------------------------------------------
  _buildSculptedBubbleWithTail(obj, q1, q2, tip) {
    const pts = obj.sculpt?.points;
    if (!pts || pts.length < 3) return '';

    const n = pts.length;
    let passes;
    if (n <= 8) passes = 3;
    else if (n <= 16) passes = 2;
    else if (n >= 40) passes = 1;   // rect (~48 pts) : 1 passe légère
    else passes = 0;                // ovale (24 pts) : pas de pré-lissage

    let abs = pts.map(p => ({ x: p.x, y: p.y }));

    for (let pass = 0; pass < passes; pass++) {
      const s = [];
      for (let i = 0; i < abs.length; i++) {
        const prev = abs[(i - 1 + abs.length) % abs.length];
        const curr = abs[i];
        const next = abs[(i + 1) % abs.length];
        s.push({
          x: (prev.x + curr.x * 2 + next.x) / 4,
          y: (prev.y + curr.y * 2 + next.y) / 4
        });
      }
      abs = s;
    }

    // Trouve les segments les plus proches de q1 et q2
    const findSegment = (p) => {
      let best = { idx: 0, t: 0, dist: Infinity };
      for (let i = 0; i < abs.length; i++) {
        const a = abs[i];
        const b = abs[(i + 1) % abs.length];
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const len2 = dx * dx + dy * dy || 1;
        let tt = ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2;
        tt = Math.max(0, Math.min(1, tt));
        const px = a.x + tt * dx;
        const py = a.y + tt * dy;
        const d = Math.hypot(p.x - px, p.y - py);
        if (d < best.dist) {
          best = { idx: i, t: tt, dist: d };
        }
      }
      return best;
    };

    const seg1 = findSegment(q1);
    const seg2 = findSegment(q2);

    const segCount = abs.length;
    const pos1 = seg1.idx + seg1.t;
    const pos2 = seg2.idx + seg2.t;
    const spanDirect = ((pos2 - pos1) % segCount + segCount) % segCount;
    const spanInverse = ((pos1 - pos2) % segCount + segCount) % segCount;

    let startPt, endPt, startPos, endPos;
    if (spanDirect >= spanInverse) {
      startPt = q1; endPt = q2; startPos = pos1; endPos = pos2;
    } else {
      startPt = q2; endPt = q1; startPos = pos2; endPos = pos1;
    }

    // Construit le chemin en suivant le polygone, mais avec des courbes
    // de Bézier entre chaque point (comme _buildBubbleSculptedPath)
    // pour que la bulle reste lisse quand on lui ajoute une queue.

    // Détermine les points à parcourir (de startIdx+1 jusqu'à endIdx)
    const startIdx = Math.floor(startPos);
    const endIdx = Math.floor(endPos);
    const sameSeg = (startIdx === endIdx);

    // Collecte les points intermédiaires du parcours
    const pathPoints = [];
    let i = (startIdx + 1) % segCount;
    let count = 0;
    while (true) {
      const seg = abs[i];
      pathPoints.push({ x: seg.x, y: seg.y });
      if (i === endIdx && !sameSeg) break;
      if (sameSeg && i === startIdx) break;
      i = (i + 1) % segCount;
      count++;
      if (count > segCount + 1) break;
    }

    // Construit le "d" :
    //   - démarre sur startPt
    //   - courbe de Bézier quadratique entre startPt et pathPoints[0]
    //   - puis entre chaque paire (pathPoints[k], pathPoints[k+1])
    //   - termine sur endPt (toujours en Bézier pour la continuité)
    //   - puis L tip, Z

    let d = `M ${startPt.x},${startPt.y}`;

    // Premier tronçon : startPt → pathPoints[0]
    // On utilise pathPoints[0] comme point de contrôle et le milieu
    // entre startPt et pathPoints[0] comme point d'arrivée.
    // Ça garde la continuité de courbure avec le reste.
    if (pathPoints.length > 0) {
      const p0 = pathPoints[0];
      const midX = (startPt.x + p0.x) / 2;
      const midY = (startPt.y + p0.y) / 2;
      d += ` Q ${startPt.x},${startPt.y} ${midX},${midY}`;
    }

    // Tronçons intermédiaires : pathPoints[k] → pathPoints[k+1]
    for (let k = 0; k < pathPoints.length - 1; k++) {
      const a = pathPoints[k];
      const b = pathPoints[k + 1];
      const midX = (a.x + b.x) / 2;
      const midY = (a.y + b.y) / 2;
      d += ` Q ${a.x},${a.y} ${midX},${midY}`;
    }

    // Dernier tronçon : dernier pathPoint → endPt
    if (pathPoints.length > 0) {
      const last = pathPoints[pathPoints.length - 1];
      const midX = (last.x + endPt.x) / 2;
      const midY = (last.y + endPt.y) / 2;
      d += ` Q ${last.x},${last.y} ${midX},${midY}`;
    }

    // Rejoint endPt en ligne droite (ou en courbe si on préfère,
    // mais c'est un point d'ancrage de la queue, donc ligne droite
    // pour que la jonction soit nette côté bulle).
    d += ` L ${endPt.x},${endPt.y}`;

    // Puis le tip (les deux côtés obliques de la queue)
    d += ` L ${tip.x},${tip.y}`;
    d += ' Z';
    return d;
  },
    // ----------------------------------------------------------
  // Construit le "d" d'une bulle sculptée (polygone fermé lissé)
  // à partir de obj.sculpt.points (coordonnées locales au <g>).
  // Lissage adaptatif : peu de points → lissage fort, beaucoup → léger.
  // ----------------------------------------------------------
  _buildBubbleSculptedPath(obj) {
    const pts = obj.sculpt?.points;
    if (!pts || pts.length < 3) return '';

    const n = pts.length;
    let passes;
    if (n <= 8) passes = 3;
    else if (n <= 16) passes = 2;
    else passes = 1;

    let abs = pts.map(p => ({ x: p.x, y: p.y }));

    for (let pass = 0; pass < passes; pass++) {
      const s = [];
      for (let i = 0; i < abs.length; i++) {
        const prev = abs[(i - 1 + abs.length) % abs.length];
        const curr = abs[i];
        const next = abs[(i + 1) % abs.length];
        s.push({
          x: (prev.x + curr.x * 2 + next.x) / 4,
          y: (prev.y + curr.y * 2 + next.y) / 4
        });
      }
      abs = s;
    }

    if (abs.length < 3) return '';

    const first = {
      x: (abs[abs.length - 1].x + abs[0].x) / 2,
      y: (abs[abs.length - 1].y + abs[0].y) / 2
    };
    let d = `M ${first.x},${first.y}`;

    for (let i = 0; i < abs.length; i++) {
      const curr = abs[i];
      const next = abs[(i + 1) % abs.length];
      const midX = (curr.x + next.x) / 2;
      const midY = (curr.y + next.y) / 2;
      d += ` Q ${curr.x},${curr.y} ${midX},${midY}`;
    }
    d += ' Z';
    return d;
  },
  // ----------------------------------------------------------
  // Construit le "d" d'une forme sculptée (polygone)
  // points : tableau de points relatifs {x, y}
  // ----------------------------------------------------------
  _buildSculptedPath(points) {
    if (!points || points.length < 3) return '';
    const str = points.map(p => `${p.x},${p.y}`).join(' ');
    return `M ${str} Z`;
  },
    // ----------------------------------------------------------
  // Initialise les points d'une forme pour la sculpture.
  // - rect     → 4 coins
  // - ellipse  → 12 points régulièrement répartis
  // - line     → 2 points (extrémités)
  // Retourne un tableau de points RELATIFS à (x1, y1).
  // ----------------------------------------------------------
  _initSculptPoints(obj) {
    const w = obj.x2 - obj.x1;
    const h = obj.y2 - obj.y1;

    if (obj.shape === 'rect') {
      return [
        { x: 0, y: 0 },
        { x: w, y: 0 },
        { x: w, y: h },
        { x: 0, y: h }
      ];
    }

    if (obj.shape === 'ellipse') {
      const cx = w / 2;
      const cy = h / 2;
      const rx = Math.abs(w) / 2;
      const ry = Math.abs(h) / 2;
      const points = [];
      const N = 12;
      for (let i = 0; i < N; i++) {
        const angle = (i / N) * Math.PI * 2;
        points.push({
          x: Math.round(cx + Math.cos(angle) * rx),
          y: Math.round(cy + Math.sin(angle) * ry)
        });
      }
      return points;
    }

    if (obj.shape === 'line') {
      return [
        { x: 0, y: 0 },
        { x: w, y: h }
      ];
    }

    return [];
  },
  // ----------------------------------------------------------
  // Contrainte Maj (carré, cercle, angle 45°)
  // ----------------------------------------------------------
  _constrainShape(kind, a, b) {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    if (kind === 'rect' || kind === 'ellipse') {
      const side = Math.max(Math.abs(dx), Math.abs(dy));
      return { x: a.x + Math.sign(dx || 1) * side, y: a.y + Math.sign(dy || 1) * side };
    }
    // Ligne : contraint à 0, 45 ou 90°
    const angle = Math.atan2(dy, dx);
    const step = Math.PI / 4;
    const snapped = Math.round(angle / step) * step;
    const len = Math.hypot(dx, dy);
    return { x: a.x + Math.cos(snapped) * len, y: a.y + Math.sin(snapped) * len };
  },

  // ----------------------------------------------------------
  // Couleur de remplissage par défaut
  // ----------------------------------------------------------
  _fillOrDefault() {
    return 'none';
  },
  // ----------------------------------------------------------
  // Cherche un tracé passant près du point p
  // ----------------------------------------------------------
  _findStrokeAt(p, c, layer) {
    const tolerance = 8;
    for (let i = layer.objects.length - 1; i >= 0; i--) {
      const o = layer.objects[i];
      if (o.type !== 'stroke' || !o.points) continue;
      for (const pt of o.points) {
        const d = Math.hypot(pt.x - p.x, pt.y - p.y);
        if (d <= tolerance) return o;
      }
    }
    return null;
  },
  
   // ----------------------------------------------------------
  // Duplique un objet : crée une copie identique avec un nouvel id,
  // décalée de quelques pixels pour qu'on la voie, dans le même calque.
  // ----------------------------------------------------------
  duplicateObject(objId) {
    const found = this._findObject(objId);
    if (!found) return;
    const { obj, layer } = found;

    // Copie profonde : tout est sérialisable (JSON)
    const copy = JSON.parse(JSON.stringify(obj));
    copy.id = crypto.randomUUID();

    // Décalage de la copie pour qu'elle soit visible
    const OFFSET = 15;
    if (copy.type === 'shape') {
      copy.x1 += OFFSET;
      copy.y1 += OFFSET;
      copy.x2 += OFFSET;
      copy.y2 += OFFSET;
      // Les points de sculpture sont relatifs à (x1, y1),
      // donc pas besoin de les décaler.
    } else if (copy.type === 'stroke') {
      copy.points = copy.points.map(p => ({ x: p.x + OFFSET, y: p.y + OFFSET }));
    } else {
      // image, bubble, text, emanata
      copy.x += OFFSET;
      copy.y += OFFSET;
      if (copy.tail) {
        copy.tail.x += OFFSET;
        copy.tail.y += OFFSET;
      }
    }

    this._pushHistory();
    this.store.update(() => {
      layer.objects.push(copy);
      const c = this.store.getCase(this.currentCaseId);
      if (c) c.modified = true;
    });

    // Sélectionne la copie (l'originale perd sa sélection)
    this.selectedObjectId = copy.id;
    this.render(this.store.getState());
  },
  
  // ----------------------------------------------------------
  // Recherche d'un objet par id
  // ----------------------------------------------------------
  _findObject(objId) {
    const c = this.store.getCase(this.currentCaseId);
    if (!c) return null;
    for (const layer of c.layers) {
      const obj = layer.objects.find(o => o.id === objId);
      if (obj) return { obj, layer };
    }
    return null;
  },

  // ----------------------------------------------------------
  // Presse-papiers interne : copier / couper / coller
  // ----------------------------------------------------------

  // Récupère les objets sélectionnés (single ou multi), dans leur calque
  // d'origine. Retourne un tableau d'objets (références directes, pas
  // des copies — c'est aux méthodes copy/cut de les cloner).
  _getSelectionObjects() {
    const c = this.store.getCase(this.currentCaseId);
    if (!c) return [];
    const ids = new Set();
    if (this._multiSelectMode && this._multiSelection.size > 0) {
      for (const id of this._multiSelection) ids.add(id);
    } else if (this.selectedObjectId) {
      ids.add(this.selectedObjectId);
    }
    const out = [];
    for (const layer of c.layers || []) {
      for (const obj of (layer.objects || [])) {
        if (ids.has(obj.id)) out.push(obj);
      }
    }
    return out;
  },

  // Copie la sélection dans le presse-papiers interne.
  copySelection() {
    const objects = this._getSelectionObjects();
    if (objects.length === 0) return;
    this._clipboard = {
      objects: objects.map(o => JSON.parse(JSON.stringify(o))),
      sourceCaseId: this.currentCaseId
    };
    this.render(this.store.getState());
  },

  // Coupe : copie puis supprime les originaux.
  cutSelection() {
    const objects = this._getSelectionObjects();
    if (objects.length === 0) return;
    this._clipboard = {
      objects: objects.map(o => JSON.parse(JSON.stringify(o))),
      sourceCaseId: this.currentCaseId
    };

    if (this._multiSelectMode && this._multiSelection.size > 0) {
      this._deleteMultiSelection();
    } else if (this.selectedObjectId) {
      this.deleteSelectedObject();
    }
  },

  // Colle le contenu du presse-papiers dans le calque actif de la case
  // courante, avec un décalage de +15 px (pour ne pas se superposer
  // exactement à l'original).
  pasteClipboard() {
    if (!this._clipboard || !Array.isArray(this._clipboard.objects) || this._clipboard.objects.length === 0) return;
    const c = this.store.getCase(this.currentCaseId);
    if (!c) return;
    const layer = c.layers.find(l => l.id === this.currentLayerId);
    if (!layer) return;

    const OFFSET = 15;
    const newIds = [];
    const copies = [];

    for (const src of this._clipboard.objects) {
      const copy = JSON.parse(JSON.stringify(src));
      copy.id = crypto.randomUUID();
      newIds.push(copy.id);

      if (copy.type === 'shape') {
        copy.x1 += OFFSET; copy.y1 += OFFSET;
        copy.x2 += OFFSET; copy.y2 += OFFSET;
      } else if (copy.type === 'stroke') {
        copy.points = copy.points.map(p => ({ x: p.x + OFFSET, y: p.y + OFFSET }));
      } else {
        copy.x += OFFSET;
        copy.y += OFFSET;
        if (copy.tail) {
          copy.tail.x += OFFSET;
          copy.tail.y += OFFSET;
        }
      }
      copies.push(copy);
    }

    this._pushHistory();
    this.store.update(() => {
      for (const copy of copies) layer.objects.push(copy);
      c.modified = true;
    });

    // Sélection : si on est en mode multi, on sélectionne les copies.
    // Sinon, si un seul objet a été collé, on le sélectionne.
    if (this._multiSelectMode) {
      this._multiSelection = new Set(newIds);
    } else if (newIds.length === 1) {
      this.selectedObjectId = newIds[0];
    }

    this.render(this.store.getState());
  },

  // ----------------------------------------------------------
  // Panneau Actions (boutons contextuels selon l'objet sélectionné)
  // ----------------------------------------------------------
  _renderActions(c) {
    if (!this.actionsEl) return;

    const hasSelection =
      !!this.selectedObjectId ||
      (this._multiSelectMode && this._multiSelection.size > 0);
    const hasClipboard =
      !!(this._clipboard && Array.isArray(this._clipboard.objects) && this._clipboard.objects.length > 0);

    // Icônes SVG (style "feather")
    const copySvg =
      '<rect x="9" y="9" width="13" height="13" rx="2" ry="2"/>' +
      '<path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>';
    const cutSvg =
      '<circle cx="6" cy="6" r="3"/>' +
      '<circle cx="6" cy="18" r="3"/>' +
      '<line x1="20" y1="4" x2="8.12" y2="15.88"/>' +
      '<line x1="14.47" y1="14.48" x2="20" y2="20"/>' +
      '<line x1="8.12" y1="8.12" x2="12" y2="12"/>';
    const pasteSvg =
      '<path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/>' +
      '<rect x="8" y="2" width="8" height="4" rx="1" ry="1"/>';
    const trashSvg =
      '<polyline points="3 6 5 6 21 6"/>' +
      '<path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/>' +
      '<path d="M10 11v6"/>' +
      '<path d="M14 11v6"/>' +
      '<path d="M9 6V4a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2"/>';

    // Construit un bouton-icône carré qui remplit sa cellule flex.
    const iconBtn = (id, title, svgPath, enabled, danger = false) => {
      const col = danger ? '#c0392b' : '#1e1e2e';
      const bg = danger ? '#fff5f5' : '#f0f0f3';
      const border = danger ? '#f5b7b1' : '#dcdce0';
      return `
        <button id="${id}" title="${title}" ${enabled ? '' : 'disabled'}
          style="flex:1;height:32px;padding:0;display:flex;align-items:center;justify-content:center;
                 border:1px solid ${border};border-radius:4px;background:${bg};color:${col};
                 cursor:${enabled ? 'pointer' : 'not-allowed'};opacity:${enabled ? '1' : '0.35'};">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor"
               stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            ${svgPath}
          </svg>
        </button>
      `;
    };

    // Rangée commune (toujours visible, en bas du panneau)
    const actionRow = `
      <div class="prop-row" style="gap:4px;margin-top:8px;">
        ${iconBtn('comp-action-copy', 'Copier (Ctrl+C)', copySvg, hasSelection, false)}
        ${iconBtn('comp-action-cut', 'Couper (Ctrl+X)', cutSvg, hasSelection, false)}
        ${iconBtn('comp-action-paste', 'Coller (Ctrl+V)', pasteSvg, hasClipboard, false)}
        ${iconBtn('comp-action-delete', 'Supprimer (Suppr)', trashSvg, hasSelection, true)}
      </div>
    `;

    // Contenu spécifique au-dessus de la rangée d'actions.
    let contentHtml = '';

    if (!hasSelection) {
      contentHtml = `<p style="font-size:12px;color:#888;font-style:italic;margin:0 0 8px;">Sélectionnez un objet pour voir les actions disponibles.</p>`;
    } else if (this._multiSelectMode && this._multiSelection.size > 0) {
      const n = this._multiSelection.size;
      contentHtml = `<p style="font-size:12px;color:#3b82f6;font-weight:600;margin:0 0 8px;">${n} objet${n > 1 ? 's' : ''} sélectionné${n > 1 ? 's' : ''}</p>`;
    } else {
      const found = this._findObject(this.selectedObjectId);
      if (!found) {
        contentHtml = `<p style="font-size:12px;color:#888;font-style:italic;margin:0 0 8px;">Sélectionnez un objet pour voir les actions disponibles.</p>`;
      } else if (found.obj.type === 'image') {
        // Boutons spécifiques aux images
        const obj = found.obj;
        const cLocked = !!c.locked;
        const canFit = !obj.rotation && !cLocked;
        const canCropToCase = !obj.rotation;
        const _lm = obj.x;
        const _tm = obj.y;
        const _rm = c.w - (obj.x + obj.w);
        const _bm = c.h - (obj.y + obj.h);
        const _tolM = 2;
        const _marginSym = (
          Math.abs(_lm - _tm) < _tolM &&
          Math.abs(_lm - _rm) < _tolM &&
          Math.abs(_lm - _bm) < _tolM
        );
        const canMargin = !obj.rotation && _marginSym && !cLocked;

        contentHtml = `
          ${cLocked ? `<p style="font-size:11px;color:var(--fg-negative);font-style:italic;margin:0 0 8px;">🔒 Case cadenassée — cliquez sur le cadenas en haut pour déverrouiller et ajuster.</p>` : ''}
          <div class="prop-row">
            <button id="comp-img-fit" class="comp-action-btn" ${canFit ? '' : 'disabled'} title="${cLocked ? 'Case cadenassée — déverrouillez-la pour ajuster' : 'Étendre la case pour épouser exactement l\'image (forme rectangulaire)'}">
              <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0;">
                <path d="M2.5 2.5 L6.5 6.5 M2.5 2.5 L4.5 2.5 M2.5 2.5 L2.5 4.5"/>
                <path d="M13.5 2.5 L9.5 6.5 M13.5 2.5 L11.5 2.5 M13.5 2.5 L13.5 4.5"/>
                <path d="M2.5 13.5 L6.5 9.5 M2.5 13.5 L4.5 13.5 M2.5 13.5 L2.5 11.5"/>
                <path d="M13.5 13.5 L9.5 9.5 M13.5 13.5 L11.5 13.5 M13.5 13.5 L13.5 11.5"/>
              </svg>
              Ajuster la case à l'image
            </button>
          </div>
          <div class="prop-row">
            <button id="comp-img-crop-to-case" class="comp-action-btn" ${canCropToCase ? '' : 'disabled'} title="Découpe l'image selon la forme de la case et crée un nouvel asset dans la Bibliothèque">✂️ Ajuster l'image à la case</button>
          </div>
          <div class="prop-row">
            <button id="comp-img-margin" class="comp-action-btn" ${canMargin ? '' : 'disabled'} title="${cLocked ? 'Case cadenassée — déverrouillez-la pour ajouter une marge' : 'Agrandir la case de 5 px de marge autour de l\'image'}">▣ Ajouter 5 px de marge</button>
          </div>
        `;
      }
    }

    this.actionsEl.innerHTML = contentHtml + actionRow;

    // --- Flash de feedback sur un bouton, APRÈS un éventuel re-render.
    // Les actions (copier/couper/coller) appellent render() qui recrée
    // les boutons : on attend donc le frame suivant pour flasher
    // le NOUVEAU bouton, sinon le flash serait perdu avec l'ancien.
    const flashAfterRender = (selector) => {
      requestAnimationFrame(() => {
        const btn = this.actionsEl.querySelector(selector);
        if (!btn) return;
        btn.classList.add('comp-action-flash');
        setTimeout(() => btn.classList.remove('comp-action-flash'), 280);
      });
    };

    // --- Branchement : les 4 boutons de la rangée commune ---
    const copyBtn = this.actionsEl.querySelector('#comp-action-copy');
    if (copyBtn && !copyBtn.disabled) {
      copyBtn.addEventListener('click', () => {
        this.copySelection();
        flashAfterRender('#comp-action-copy');
      });
    }
    const cutBtn = this.actionsEl.querySelector('#comp-action-cut');
    if (cutBtn && !cutBtn.disabled) {
      cutBtn.addEventListener('click', () => {
        this.cutSelection();
        flashAfterRender('#comp-action-cut');
      });
    }
    const pasteBtn = this.actionsEl.querySelector('#comp-action-paste');
    if (pasteBtn && !pasteBtn.disabled) {
      pasteBtn.addEventListener('click', () => {
        this.pasteClipboard();
        flashAfterRender('#comp-action-paste');
      });
    }
    const deleteBtn = this.actionsEl.querySelector('#comp-action-delete');
    if (deleteBtn && !deleteBtn.disabled) {
      deleteBtn.addEventListener('click', () => {
        // Pas de flash sur Supprimer : l'objet disparaît, c'est
        // déjà le feedback visuel. On supprime la sélection ou l'objet.
        if (this._multiSelectMode && this._multiSelection.size > 0) {
          this._deleteMultiSelection();
        } else if (this.selectedObjectId) {
          this.deleteSelectedObject();
        }
      });
    }

    // --- Branchement : boutons spécifiques aux images (si présents) ---
    if (hasSelection && !this._multiSelectMode && this.selectedObjectId) {
      const found = this._findObject(this.selectedObjectId);
      if (found && found.obj.type === 'image') {
        const obj = found.obj;
        const fitBtn = this.actionsEl.querySelector('#comp-img-fit');
        if (fitBtn && !fitBtn.disabled) {
          fitBtn.addEventListener('click', () => this._fitCaseToImage(obj.id));
        }
        const marginBtn = this.actionsEl.querySelector('#comp-img-margin');
        if (marginBtn && !marginBtn.disabled) {
          marginBtn.addEventListener('click', () => this._addMarginToImage(obj.id));
        }
        const cropToCaseBtn = this.actionsEl.querySelector('#comp-img-crop-to-case');
        if (cropToCaseBtn && !cropToCaseBtn.disabled) {
          cropToCaseBtn.addEventListener('click', () => this._adjustImageToCase(obj.id));
        }
      }
    }
  },

  // ----------------------------------------------------------
  // Ajoute un filtre de flou individuel à un élément SVG
  // ----------------------------------------------------------
  _attachBlurFilter(el, obj) {
    const filterId = 'comp-blur-' + obj.id;
    let filter = this.svgEl.querySelector('#' + filterId);
    if (!filter) {
      filter = document.createElementNS(SVG_NS, 'filter');
      filter.setAttribute('id', filterId);
      const blur = document.createElementNS(SVG_NS, 'feGaussianBlur');
      blur.setAttribute('stdDeviation', obj.blur || 0);
      filter.appendChild(blur);
      const defs = this.svgEl.querySelector('defs');
      if (defs) defs.appendChild(filter);
    }

    // Zone du filtre adaptée à l'intensité du flou.
    // Au lieu de -100%/300% fixes (zone 9x plus grande que nécessaire),
    // on ajuste la marge en % de la bbox : petit flou = petite zone.
    // → gain de perf notable sur les petits flous.
    const blurVal = obj.blur || 0;
    // Marge mini 20% (couvre flou jusqu'à ~5), maxi 80% (flou jusqu'à ~25).
    const padPercent = Math.min(80, Math.max(20, Math.ceil(blurVal * 3)));
    filter.setAttribute('x', `-${padPercent}%`);
    filter.setAttribute('y', `-${padPercent}%`);
    filter.setAttribute('width', `${100 + 2 * padPercent}%`);
    filter.setAttribute('height', `${100 + 2 * padPercent}%`);

    const blurEl = filter.querySelector('feGaussianBlur');
    if (blurEl) blurEl.setAttribute('stdDeviation', blurVal);

    el.setAttribute('filter', `url(#${filterId})`);
    // Demande au navigateur de préparer le GPU pour ce filtre.
    el.style.willChange = 'filter';
  },
  // ----------------------------------------------------------
  // Mise à jour ultra-ciblée pendant un drag d'objet : on ne
  // reconstruit QUE le transform (ou le path, selon le type) du
  // <g> concerné, dans la couche normale ET la couche overflow,
  // plus le cadre de sélection et ses poignées.
  // Évite les _renderStage + _renderLayers + _renderProps complets
  // à chaque mousemove (très coûteux sur GPU faible).
  // ----------------------------------------------------------
  _quickUpdateDuringDrag(obj) {
    const allGs = this.svgEl.querySelectorAll(
      `.comp-obj-g[data-object-id="${obj.id}"]`
    );

    for (const g of allGs) {
      const isOverflow = !!g.closest('.comp-overflow-g');

      if (obj.type === 'image') {
        const cx = obj.w / 2, cy = obj.h / 2;
        const sx = obj.flipH ? -1 : 1;
        const sy = obj.flipV ? -1 : 1;
        const rot = obj.rotation || 0;
        g.setAttribute('transform',
          `translate(${obj.x} ${obj.y}) translate(${cx} ${cy}) scale(${sx} ${sy}) rotate(${rot}) translate(${-cx} ${-cy})`);
      } else if (obj.type === 'bubble' || obj.type === 'text' || obj.type === 'emanata') {
        const cx = obj.w / 2, cy = obj.h / 2;
        const rot = obj.rotation || 0;
        g.setAttribute('transform',
          `translate(${obj.x} ${obj.y}) translate(${cx} ${cy}) rotate(${rot}) translate(${-cx} ${-cy})`);
      } else if (obj.type === 'shape') {
        let d;
        if (obj.sculpt?.points && obj.sculpt.points.length >= 3) {
          const absPts = obj.sculpt.points.map(p => ({
            x: obj.x1 + p.x, y: obj.y1 + p.y
          }));
          d = this._buildSculptedPath(absPts);
        } else {
          d = this._buildShapePath(
            obj.shape,
            { x: obj.x1, y: obj.y1 },
            { x: obj.x2, y: obj.y2 },
            obj.radius || 0,
            obj.arc || null
          );
        }
        g.querySelectorAll('path').forEach(p => p.setAttribute('d', d));
        if (!isOverflow && obj.shape === 'line') {
          const hit = g.querySelector('rect[fill="transparent"]');
          if (hit) {
            const x = Math.min(obj.x1, obj.x2);
            const y = Math.min(obj.y1, obj.y2);
            const w = Math.abs(obj.x2 - obj.x1);
            const h = Math.abs(obj.y2 - obj.y1);
            hit.setAttribute('x', x);
            hit.setAttribute('y', y);
            hit.setAttribute('width', Math.max(1, w));
            hit.setAttribute('height', Math.max(1, h));
          }
        }
        const rot = obj.rotation || 0;
        if (rot) {
          const bbox = this._getObjectBBox(obj);
          const ccx = bbox.x + bbox.w / 2;
          const ccy = bbox.y + bbox.h / 2;
          g.setAttribute('transform', `rotate(${rot} ${ccx} ${ccy})`);
        } else {
          g.removeAttribute('transform');
        }
      } else if (obj.type === 'stroke') {
        let d = this._strokeToPathD(obj.points, obj.smoothness || 0);
        if (obj.closed && !d.trim().endsWith('Z')) d += ' Z';
        g.querySelectorAll('path').forEach(p => p.setAttribute('d', d));

        // Met à jour le rect hitbox bbox (uniquement pour les tracés ouverts)
        if (!obj.closed) {
          const surfaceHit = g.querySelector('.comp-obj-surface-hit');
          if (surfaceHit) {
            const bbox = this._getObjectBBox(obj);
            surfaceHit.setAttribute('x', bbox.x);
            surfaceHit.setAttribute('y', bbox.y);
            surfaceHit.setAttribute('width', Math.max(1, bbox.w));
            surfaceHit.setAttribute('height', Math.max(1, bbox.h));
          }
        }

        const rot = obj.rotation || 0;
        if (rot) {
          const bbox = this._getObjectBBox(obj);
          const ccx = bbox.x + bbox.w / 2;
          const ccy = bbox.y + bbox.h / 2;
          g.setAttribute('transform', `rotate(${rot} ${ccx} ${ccy})`);
        } else {
          g.removeAttribute('transform');
        }
      }
    }

    // Cadre + poignées : on vide l'overlay et on redessine.
    // (L'overlay ne contient que les poignées de l'objet sélectionné.)
    if (this._handlesOverlay) {
      while (this._handlesOverlay.firstChild) {
        this._handlesOverlay.removeChild(this._handlesOverlay.firstChild);
      }
    }
    const gMain = Array.from(allGs).find(g => !g.closest('.comp-overflow-g'));
    if (gMain) {
      const frame = gMain.querySelector('.comp-obj-frame');
      if (frame) frame.remove();
      this._appendSelectionFrame(gMain, obj);
    }
  },
  
  // ----------------------------------------------------------
  // Mise à jour rapide d'une bulle pendant un drag de queue
  // ou de sommet de sculpture.
  // On reconstruit UNIQUEMENT les <g> de cette bulle (overflow
  // + principal) via _buildObjectNode, sans re-render global.
  // Le cadre + les poignées + les sommets de sculpture sont
  // réattachés automatiquement par _appendSelectionFrame.
  // ----------------------------------------------------------
  _quickUpdateBubble(obj) {
    const c = this.store.getCase(this.currentCaseId);
    if (!c) return;
    const layer = (c.layers || []).find(l =>
      (l.objects || []).some(o => o.id === obj.id)
    );
    if (!layer) return;

    // Vide l'overlay AVANT reconstruction : _appendSelectionFrame
    // (appelée depuis _buildObjectNode pour le <g> principal) va
    // y réattacher le cadre, les poignées et les sommets.
    if (this._handlesOverlay) {
      while (this._handlesOverlay.firstChild) {
        this._handlesOverlay.removeChild(this._handlesOverlay.firstChild);
      }
    }

    // Reconstruit les <g> de cette bulle (overflow + principal)
    const allGs = Array.from(this.svgEl.querySelectorAll(
      `.comp-obj-g[data-object-id="${obj.id}"]`
    ));
    for (const oldG of allGs) {
      const isOverflow = !!oldG.closest('.comp-overflow-g');
      const newG = this._buildObjectNode(obj, layer, isOverflow);
      oldG.replaceWith(newG);
    }
  },
  
  // ----------------------------------------------------------
  // Mise à jour rapide pendant un redimensionnement.
  // Optimisé pour images et textes (les plus fréquents) :
  // on ne touche QUE le <g> concerné, pas de render() complet.
  // Pour les autres types (formes, tracés, bulles), on retombe
  // sur render() qui reste nécessaire (géométrie complexe).
  // ----------------------------------------------------------
  _quickResizeDuringDrag(obj) {
    if (obj.type !== 'image' && obj.type !== 'text') {
      this.render(this.store.getState());
      return;
    }

    const allGs = this.svgEl.querySelectorAll(
      `.comp-obj-g[data-object-id="${obj.id}"]`
    );

    const cx = obj.w / 2, cy = obj.h / 2;
    const rot = obj.rotation || 0;

    for (const g of allGs) {
      if (obj.type === 'image') {
        const sx = obj.flipH ? -1 : 1;
        const sy = obj.flipV ? -1 : 1;
        g.setAttribute('transform',
          `translate(${obj.x} ${obj.y}) translate(${cx} ${cy}) scale(${sx} ${sy}) rotate(${rot}) translate(${-cx} ${-cy})`);
        g.querySelectorAll('image').forEach(img => {
          img.setAttribute('width', obj.w);
          img.setAttribute('height', obj.h);
        });
      } else if (obj.type === 'text') {
        g.setAttribute('transform',
          `translate(${obj.x} ${obj.y}) translate(${cx} ${cy}) rotate(${rot}) translate(${-cx} ${-cy})`);
        g.querySelectorAll('foreignObject').forEach(fo => {
          fo.setAttribute('width', obj.w);
          fo.setAttribute('height', obj.h);
          const inner = fo.querySelector('div');
          if (inner) {
            inner.style.width = obj.w + 'px';
            inner.style.height = obj.h + 'px';
          }
        });
      }
    }

    // Redessine le cadre + les poignées (bbox a changé)
    if (this._handlesOverlay) {
      while (this._handlesOverlay.firstChild) {
        this._handlesOverlay.removeChild(this._handlesOverlay.firstChild);
      }
    }
    const gMain = Array.from(allGs).find(g => !g.closest('.comp-overflow-g'));
    if (gMain) {
      const frame = gMain.querySelector('.comp-obj-frame');
      if (frame) frame.remove();
      this._appendSelectionFrame(gMain, obj);
    }
  },  
  
  // ----------------------------------------------------------
  // Déplacement d'un objet
  // ----------------------------------------------------------
  startDragObject(e, objId) {
    const found = this._findObject(objId);
    if (!found) return;
    const obj = found.obj;
    
        // --- Comportement spécial en mode multi-select ---
    if (this._multiSelectMode) {
      const startX = e.clientX;
      const startY = e.clientY;
      let dragging = false;

      const onMove = (ev) => {
        const dist = Math.hypot(ev.clientX - startX, ev.clientY - startY);
        if (!dragging && dist > 4) {
          dragging = true;

          // Si l'objet cliqué n'était pas dans la sélection, on l'ajoute
          // avant de déplacer tout le groupe (comportement Figma/Illustrator).
          if (!this._multiSelection.has(objId)) {
            this._multiSelection.add(objId);
            this.render(this.store.getState());
          }

          this._startDragMultiSelection(ev);
          cleanup();
        }
      };

      const onUp = () => {
        // Clic sans mouvement : toggle l'objet dans la sélection
        if (!dragging) {
          if (this._multiSelection.has(objId)) {
            this._multiSelection.delete(objId);
          } else {
            this._multiSelection.add(objId);
          }
          this.render(this.store.getState());
        }
        cleanup();
      };

      const cleanup = () => {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
      };

      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
      return;
    }

    const c = this.store.getCase(this.currentCaseId);
    if (!c) return;

    // CORRECTION : eventToPageCoords gère le PAD du SVG (200 px de marge
    // autour de la case). L'ancien calcul (c.w / rect.width) oubliait ce PAD,
    // ce qui sous-estimait le déplacement de ~40 % et créait un décalage
    // croissant entre le curseur et l'objet.
    const startPt = this.eventToPageCoords(e);

    this._pushHistory();

    // Snapshot selon le type
    let snapshot;
    if (obj.type === 'image' || obj.type === 'text' || obj.type === 'emanata') {
      snapshot = { x: obj.x, y: obj.y };
    } else if (obj.type === 'bubble') {
      snapshot = { x: obj.x, y: obj.y, tail: obj.tail ? { x: obj.tail.x, y: obj.tail.y } : null };
    } else if (obj.type === 'shape') {
      snapshot = { x1: obj.x1, y1: obj.y1, x2: obj.x2, y2: obj.y2 };
    } else if (obj.type === 'stroke') {
      snapshot = { points: obj.points.map(p => ({ x: p.x, y: p.y })) };
    }

    // Récupère les <g> de l'objet (couche normale + couche débordement)
    // et mémorise leur transform d'origine.
    const allGs = this.svgEl.querySelectorAll(
      `.comp-obj-g[data-object-id="${obj.id}"]`
    );
    const origTransforms = new Map();
    for (const g of allGs) {
      origTransforms.set(g, g.getAttribute('transform') || '');
    }
    const overlayTransform = this._handlesOverlay
      ? (this._handlesOverlay.getAttribute('transform') || '')
      : '';

    let lastDx = 0, lastDy = 0;

    const onMove = (ev) => {
      // Coordonnées page correctes (tiennent compte du PAD)
      const curPt = this.eventToPageCoords(ev);
      const dx = curPt.x - startPt.x;
      const dy = curPt.y - startPt.y;
      lastDx = dx;
      lastDy = dy;

      // Translation ultra-rapide : un seul attribut par <g>.
      // dx, dy sont en coordonnées page (repère du SVG),
      // c'est exactement ce qu'attend le transform du <g>.
      const translateStr = `translate(${dx} ${dy})`;
      for (const g of allGs) {
        const orig = origTransforms.get(g);
        g.setAttribute('transform', orig ? `${translateStr} ${orig}` : translateStr);
      }
      if (this._handlesOverlay) {
        this._handlesOverlay.setAttribute('transform',
          overlayTransform ? `${translateStr} ${overlayTransform}` : translateStr);
      }
    };

    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);

      // Retire les transforms temporaires
      for (const g of allGs) {
        const orig = origTransforms.get(g);
        if (orig) g.setAttribute('transform', orig);
        else g.removeAttribute('transform');
      }
      if (this._handlesOverlay) {
        if (overlayTransform) this._handlesOverlay.setAttribute('transform', overlayTransform);
        else this._handlesOverlay.removeAttribute('transform');
      }

      // Applique le déplacement à la donnée une seule fois
      if (lastDx !== 0 || lastDy !== 0) {
        if (obj.type === 'image' || obj.type === 'text' || obj.type === 'emanata') {
          obj.x = snapshot.x + lastDx;
          obj.y = snapshot.y + lastDy;
        } else if (obj.type === 'bubble') {
          obj.x = snapshot.x + lastDx;
          obj.y = snapshot.y + lastDy;
          if (snapshot.tail) {
            obj.tail = {
              x: snapshot.tail.x + lastDx,
              y: snapshot.tail.y + lastDy,
              q1Offset: obj.tail?.q1Offset,
              q2Offset: obj.tail?.q2Offset
            };
          }
        } else if (obj.type === 'shape') {
          obj.x1 = snapshot.x1 + lastDx;
          obj.y1 = snapshot.y1 + lastDy;
          obj.x2 = snapshot.x2 + lastDx;
          obj.y2 = snapshot.y2 + lastDy;
        } else if (obj.type === 'stroke') {
          obj.points = snapshot.points.map(p => ({
            x: p.x + lastDx,
            y: p.y + lastDy
          }));
        }
      }

      this.store.update(() => {}, { silent: true });
      this.render(this.store.getState());
    };
    
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  },
    // ----------------------------------------------------------
  // Drag de la poignée d'arc (ouverture/fermeture d'une ellipse)
  // ----------------------------------------------------------
  startArcHandleDrag(e, objId, which = 'end') {
    const found = this._findObject(objId);
    if (!found) return;
    const obj = found.obj;
    if (obj.type !== 'shape' || obj.shape !== 'ellipse') return;

    const cx = (obj.x1 + obj.x2) / 2;
    const cy = (obj.y1 + obj.y2) / 2;
    const rx = Math.abs(obj.x2 - obj.x1) / 2;
    const ry = Math.abs(obj.y2 - obj.y1) / 2;
    if (rx === 0 || ry === 0) return;

    // Snapshot pour l'undo
    this._pushHistory();

    // Valeurs de départ
    let startAngle = obj.arc?.startAngle ?? 0;
    let endAngle = obj.arc?.endAngle ?? 90;

    // Si pas d'arc : on en crée un (le clic sur 'end' ouvre l'arc)
    if (!obj.arc && which === 'end') {
      this.store.update(() => {
        obj.arc = { startAngle: 0, endAngle: 90 };
      });
      startAngle = 0;
      endAngle = 90;
    }

    const onMove = (ev) => {
      const { x, y } = this.eventToPageCoords(ev);
      const dx = x - cx;
      const dy = y - cy;
      let angle = (Math.atan2(dy, dx) * 180) / Math.PI;
      if (angle < 0) angle += 360;
      if (ev.shiftKey) angle = Math.round(angle / 15) * 15;

      if (which === 'end') {
        endAngle = angle;
        let delta = endAngle - startAngle;
        while (delta < 0) delta += 360;
        if (delta < 5 || delta > 355) {
          obj.arc = null;
        } else {
          obj.arc = { startAngle, endAngle };
        }
      } else {
        startAngle = angle;
        let delta = endAngle - startAngle;
        while (delta < 0) delta += 360;
        if (delta < 5 || delta > 355) {
          obj.arc = null;
        } else {
          obj.arc = { startAngle, endAngle };
        }
      }

      this._updateArcPathOnly(obj);
      this._refreshArcHandle(obj);
    };

    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      this.store.update(() => {}, { silent: true });
      this.render(this.store.getState());
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  },
  // ----------------------------------------------------------
  // Met à jour uniquement le path d'une ellipse (sans reconstruire le DOM)
  // ----------------------------------------------------------
  _updateArcPathOnly(obj) {
    const g = this.svgEl.querySelector(`.comp-obj-g[data-object-id="${obj.id}"]`);
    if (!g) return;

    let d;
    if (obj.sculpt?.points && obj.sculpt.points.length >= 3) {
      const absPts = obj.sculpt.points.map(p => ({
        x: obj.x1 + p.x,
        y: obj.y1 + p.y
      }));
      d = this._buildSculptedPath(absPts);
    } else {
      d = this._buildShapePath(
        obj.shape,
        { x: obj.x1, y: obj.y1 },
        { x: obj.x2, y: obj.y2 },
        obj.radius || 0,
        obj.arc || null
      );
    }

    const isOpenArc = obj.shape === 'ellipse' && obj.arc && typeof obj.arc.startAngle === 'number' && !obj.arc.closeSector;

    g.querySelectorAll('path').forEach(p => {
      p.setAttribute('d', d);
      const s = p.getAttribute('stroke');
      // Path de rendu (avec stroke visible) : on ajuste le fill
      if (s && s !== 'transparent') {
        p.setAttribute('fill', (isOpenArc || !obj.fill || obj.fill === 'none') ? 'none' : obj.fill);
      }
    });
  },

  // ----------------------------------------------------------
  // Repositionne la poignée d'arc pendant le drag
  // ----------------------------------------------------------
  _refreshArcHandle(obj) {
    if (!this._handlesOverlay) return;
    const cx = (obj.x1 + obj.x2) / 2;
    const cy = (obj.y1 + obj.y2) / 2;
    const rx = Math.abs(obj.x2 - obj.x1) / 2;
    const ry = Math.abs(obj.y2 - obj.y1) / 2;

    // Point end
    const endHandle = this._handlesOverlay.querySelector('.comp-arc-handle[data-arc-handle="end"]');
    if (endHandle) {
      const endAngle = obj.arc?.endAngle ?? 90;
      const endRad = (endAngle * Math.PI) / 180;
      endHandle.setAttribute('cx', cx + Math.cos(endRad) * rx);
      endHandle.setAttribute('cy', cy + Math.sin(endRad) * ry);
    }

    // Point start
    const startHandle = this._handlesOverlay.querySelector('.comp-arc-handle[data-arc-handle="start"]');
    if (startHandle && obj.arc) {
      const startRad = (obj.arc.startAngle * Math.PI) / 180;
      startHandle.setAttribute('cx', cx + Math.cos(startRad) * rx);
      startHandle.setAttribute('cy', cy + Math.sin(startRad) * ry);
    }
  },



  // ----------------------------------------------------------
  // Redimensionnement d'un objet
  // ----------------------------------------------------------
  startResizeObject(e, objId, handle) {
    const found = this._findObject(objId);
    if (!found) return;
    const obj = found.obj;

    const c = this.store.getCase(this.currentCaseId);
    const startPt = this.eventToPageCoords(e);

    this._pushHistory();
    
    // Détermine si on déforme (poignées milieu) ou si on garde
    // les proportions (poignées coin), pour les images uniquement.
    if (obj.type === 'image') {
      const isCorner =
        handle === 'nw' || handle === 'ne' ||
        handle === 'sw' || handle === 'se';
      obj.stretched = !isCorner;
    }

    // Mémorise l'état de départ
    const bbox = this._getObjectBBox(obj);

    // Snapshot des données selon le type
    let snapshot;
    if (obj.type === 'image' || obj.type === 'bubble' || obj.type === 'text' || obj.type === 'emanata') {
      snapshot = { x: obj.x, y: obj.y, w: obj.w, h: obj.h };
    } else if (obj.type === 'shape') {
      snapshot = { x1: obj.x1, y1: obj.y1, x2: obj.x2, y2: obj.y2 };
      // Si la forme est sculptée, on mémorise aussi ses points
      if (obj.sculpt?.points && obj.sculpt.points.length >= 3) {
        snapshot.sculptPoints = obj.sculpt.points.map(p => ({ x: p.x, y: p.y }));
      }
    } else if (obj.type === 'stroke') {
      snapshot = { points: obj.points.map(p => ({ x: p.x, y: p.y })), width: obj.width || 3 };
    }

    const onMove = (ev) => {
      const curPt = this.eventToPageCoords(ev);
      const dx = curPt.x - startPt.x;
      const dy = curPt.y - startPt.y;

      // Nouvelle bounding box
      let { x, y, w, h } = bbox;

      if (handle.includes('e')) w = Math.max(4, bbox.w + dx);
      if (handle.includes('w')) { w = Math.max(4, bbox.w - dx); x = bbox.x + (bbox.w - w); }
      if (handle.includes('s')) h = Math.max(4, bbox.h + dy);
      if (handle.includes('n')) { h = Math.max(4, bbox.h - dy); y = bbox.y + (bbox.h - h); }

      // Ratio d'échelle
      const scaleX = bbox.w > 0 ? (w / bbox.w) : 1;
      const scaleY = bbox.h > 0 ? (h / bbox.h) : 1;

      // Applique selon le type
      if (obj.type === 'image' || obj.type === 'bubble' || obj.type === 'text' || obj.type === 'emanata') {
        obj.x = Math.round(x);
        obj.y = Math.round(y);
        obj.w = Math.round(w);
        obj.h = Math.round(h);
      } else if (obj.type === 'shape') {
        // Met à jour la boîte englobante
        obj.x1 = Math.round(x + (snapshot.x1 - bbox.x) * scaleX);
        obj.y1 = Math.round(y + (snapshot.y1 - bbox.y) * scaleY);
        obj.x2 = Math.round(x + (snapshot.x2 - bbox.x) * scaleX);
        obj.y2 = Math.round(y + (snapshot.y2 - bbox.y) * scaleY);

        // Si la forme est sculptée, on rescale les points proportionnellement
        if (snapshot.sculptPoints) {
          obj.sculpt.points = snapshot.sculptPoints.map(p => ({
            x: Math.round(p.x * scaleX),
            y: Math.round(p.y * scaleY)
          }));
        }
      } else if (obj.type === 'stroke') {
        obj.points = snapshot.points.map(p => ({
          x: Math.round(x + (p.x - bbox.x) * scaleX),
          y: Math.round(y + (p.y - bbox.y) * scaleY)
        }));
        obj.width = Math.max(0.5, snapshot.width * ((scaleX + scaleY) / 2));
      }

      // Mise à jour ciblée : rapide pour tous les types.
      if (obj.type === 'image' || obj.type === 'text') {
        this._quickResizeDuringDrag(obj);
      } else if (obj.type === 'bubble' || obj.type === 'emanata') {
        // Bulles et émanatas : la forme dépend de w et h, il faut
        // reconstruire le <g> entier pour que le redimensionnement
        // soit visible en temps réel.
        this._quickUpdateBubble(obj);
      } else {
        this._quickUpdateDuringDrag(obj);
        // Pour les formes sculptées, les sommets doivent suivre
        if (obj.type === 'shape' && obj.sculpt?.active && obj.sculpt.points) {
          this._refreshVertices(obj);
        }
      }
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      this.store.update(() => {}, { silent: true });
      this.render(this.store.getState());
      
      // Après un resize d'image NON déformée, recadrer la boîte sur la
      // zone réellement occupée par l'image (élimine le letterboxing
      // dû à preserveAspectRatio="meet"), pour que le filet colle.
      if (obj.type === 'image' && !obj.stretched) {
        const asset = this.store.getAsset(obj.assetId);
        if (asset && asset.currentSrc) {
          const img = new Image();
          img.onload = () => {
            const nW = img.naturalWidth || 1;
            const nH = img.naturalHeight || 1;
            const imgRatio = nW / nH;
            const boxRatio = obj.w / obj.h;
            
            let visW, visH, visX, visY;
            if (imgRatio > boxRatio) {
              visW = obj.w; visH = obj.w / imgRatio;
              visX = 0; visY = (obj.h - visH) / 2;
            } else if (imgRatio < boxRatio) {
              visH = obj.h; visW = obj.h * imgRatio;
              visX = (obj.w - visW) / 2; visY = 0;
            } else {
              visW = obj.w; visH = obj.h; visX = 0; visY = 0;
            }
            
            // Si le letterboxing est négligeable (< 2 px), on ne touche à rien.
            if (visW > obj.w - 2 && visH > obj.h - 2) return;
            
            this.store.update(() => {
              obj.x = Math.round(obj.x + visX);
              obj.y = Math.round(obj.y + visY);
              obj.w = Math.max(1, Math.round(visW));
              obj.h = Math.max(1, Math.round(visH));
              const cc = this.store.getCase(this.currentCaseId);
              if (cc) cc.modified = true;
            });
            this.render(this.store.getState());
          };
          img.src = asset.currentSrc;
        }
      }
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  },

 
  // ----------------------------------------------------------
  // Liste des calques
  // ----------------------------------------------------------
    _renderLayers(c) {
    const layers = [...c.layers].sort((a, b) => b.order - a.order);
    let html = '';
    layers.forEach((l, idxInList) => {
      const active = l.id === this.currentLayerId ? ' active' : '';
      const hidden = l.visible === false;
      const expanded = this._expandedLayers.has(l.id);
      const objects = l.objects || [];
      // La liste `layers` est triée par order DÉCROISSANT : idxInList=0
      // = order le plus grand = calque au-dessus. On ne peut donc pas
      // monter le premier, ni descendre le dernier.
      const canMoveUp = idxInList > 0;
      const canMoveDown = idxInList < layers.length - 1;

      // Libellé de chaque objet
      // On affiche les objets dans l'ordre INVERSE du tableau,
      // pour que le dernier objet du tableau (dessiné en dernier,
      // donc au-dessus dans la scène) soit affiché en haut de la liste.
      const objectsHTML = [...objects].reverse().map((obj, idxInList) => {
        // Index de l'objet dans le tableau ORIGINAL (pas la liste
        // affichée qui est inversée). Sert à calculer l'état des
        // boutons ▲▼.
        //   - objets.length - 1 = dernier du tableau = plus haut dans la scène
        //   - 0 = premier du tableau = plus bas dans la scène
        const originalIdx = objects.length - 1 - idxInList;
        const canMoveUp = originalIdx < objects.length - 1;
        const canMoveDown = originalIdx > 0;

        let icon, label;
        if (obj.type === 'image') {
          const a = this.store.getAsset(obj.assetId);
          icon = '🖼';
          label = a ? `Image (${a.name})` : 'Image';
        } else if (obj.type === 'shape') {
          if (obj.sculpt?.points && obj.sculpt.points.length >= 3) {
            icon = '⬡';
            label = 'Forme sculptée';
          } else if (obj.shape === 'rect') {
            icon = '▭';
            label = 'Rectangle';
          } else if (obj.shape === 'ellipse') {
            icon = '◯';
            label = 'Ovale';
          } else if (obj.shape === 'line') {
            icon = '╱';
            label = 'Ligne';
          } else {
            icon = '▢';
            label = 'Forme';
          }
        } else if (obj.type === 'stroke') {
          icon = '✏️';
          label = `Tracé (${obj.points?.length || 0} pts)`;
        } else if (obj.type === 'bubble') {
          icon = '💬';
          label = `Bulle (${obj.shape})`;
        } else if (obj.type === 'text') {
          icon = 'T';
          const preview = (obj.text || '').trim().slice(0, 20);
          label = preview ? `Texte : ${preview}` : 'Texte';
        } else if (obj.type === 'emanata') {
          const def = EMANATAS.find(e => e.id === obj.emanataId);
          icon = '💥';
          label = `Émanata : ${def ? def.name : obj.emanataId}`;
        } else {
          icon = '❓';
          label = 'Objet';
        }
        // La classe "selected" s'applique si l'objet est l'objet
        // simple sélectionné OU s'il fait partie de la multi-sélection
        // (Ctrl+clic dans la liste, ou rectangle de sélection sur le stage).
        const isMultiSelected = this._multiSelection.has(obj.id);
        const selClass = (obj.id === this.selectedObjectId || isMultiSelected) ? ' selected' : '';
        const isHidden = obj.visible === false;
        const eyeIcon = isHidden ? '🚫' : '👁';
        const eyeTitle = isHidden ? 'Afficher cet objet' : 'Cacher cet objet';
        return `
          <div class="comp-layer-obj${selClass}${isHidden ? ' hidden-obj' : ''}" data-obj-id="${obj.id}" data-layer-id="${l.id}">
            <button class="comp-layer-obj-eye" data-action="toggle-obj-visible" data-obj-id="${obj.id}" title="${eyeTitle}">${eyeIcon}</button>
            <span class="comp-layer-obj-icon">${icon}</span>
            <span class="comp-layer-obj-label">${escapeHtmlComp(label)}</span>
            <button class="comp-layer-obj-move" data-action="obj-up" title="Monter" draggable="false" ${canMoveUp ? '' : 'disabled'}>▲</button>
            <button class="comp-layer-obj-move" data-action="obj-down" title="Descendre" draggable="false" ${canMoveDown ? '' : 'disabled'}>▼</button>
          </div>
        `;
      }).join('');

      const isDrawing = l.type === 'drawing';
      // Cycle de couleur pour différencier visuellement les calques.
      // 4 valeurs (0-3) qui alternent, pour que deux calques voisins
      // n'aient jamais la même teinte bleue.
      const layerCycle = idxInList % 4;
      html += `
        <div class="comp-layer-item${active}${hidden ? ' hidden' : ''}${isDrawing ? ' drawing' : ' image'}" data-layer-id="${l.id}" data-layer-cycle="${layerCycle}">
          <button class="comp-layer-arrow" data-action="toggle-expand" title="${expanded ? 'Replier' : 'Déplier'}">${expanded ? '▼' : '▶'}</button>
          <button class="comp-layer-eye" data-action="toggle-visible" title="${hidden ? 'Afficher' : 'Masquer'}">${hidden ? '🚫' : '👁'}</button>
          <span class="comp-layer-name">${escapeHtmlComp(l.name)}</span>
          <button class="comp-layer-move" data-action="up" title="Monter" draggable="false" ${canMoveUp ? '' : 'disabled'}>▲</button>
          <button class="comp-layer-move" data-action="down" title="Descendre" draggable="false" ${canMoveDown ? '' : 'disabled'}>▼</button>
          <span class="comp-layer-icon">🗂</span>
        </div>
        ${expanded ? `<div class="comp-layer-objects" data-layer-id="${l.id}">
          ${objects.length > 0 ? objectsHTML : '<span class="comp-layer-obj-empty">(calque vide)</span>'}
        </div>` : ''}
      `;
    });
    this.layersListEl.innerHTML = html;

    this.layersListEl.querySelectorAll('.comp-layer-item').forEach(item => {
      let clickTimer = null;

      item.addEventListener('click', (e) => {
              const btn = e.target.closest('button[data-action]');
        if (btn) {
          e.stopPropagation();
          if (btn.dataset.action === 'toggle-visible') {
            this.toggleLayerVisible(item.dataset.layerId);
            return;
          }
          if (btn.dataset.action === 'toggle-expand') {
            this.toggleLayerExpand(item.dataset.layerId);
            return;
          }
         
          const dir = btn.dataset.action === 'up' ? 1 : -1;
          this.moveLayer(item.dataset.layerId, dir);
          return;
        }
          // (les boutons ▲▼ ont été retirés, plus de handler)
    
        // Si on a cliqué sur le nom, on attend un peu pour voir si un
        // double-clic arrive (pour éviter un re-render prématuré qui
        // détruirait l'élément avant le dblclick).
        const isOnName = !!e.target.closest('.comp-layer-name');

        if (isOnName) {
          if (clickTimer) {
            // Un clic a déjà eu lieu → c'est un double-clic, on annule le timer
            clearTimeout(clickTimer);
            clickTimer = null;
            return; // le dblclick va prendre le relais
          }
          clickTimer = setTimeout(() => {
            clickTimer = null;
            this.selectLayer(item.dataset.layerId);
          }, 250);
          return;
        }

        // Clic ailleurs dans l'item (hors nom, hors boutons) → sélection immédiate
        this.selectLayer(item.dataset.layerId);
      }); 
     
           item.addEventListener('dblclick', (e) => {
        if (!e.target.closest('.comp-layer-name')) return;
        if (clickTimer) {
          clearTimeout(clickTimer);
          clickTimer = null;
        }
        const nameEl = item.querySelector('.comp-layer-name');
        if (nameEl) {
          e.stopPropagation();
          this._startRenameLayer(item.dataset.layerId, nameEl);
        }
      });
    });

        // Handlers sur les objets des calques dépliés
    this.layersListEl.querySelectorAll('.comp-layer-obj').forEach(objEl => {
      objEl.addEventListener('click', (e) => {
        e.stopPropagation();
        const objId = objEl.dataset.objId;
        const layerId = objEl.dataset.layerId;

        // Boutons ▲▼ (monter / descendre dans le calque).
        const moveBtn = e.target.closest('button[data-action^="obj-"]');
        if (moveBtn && !moveBtn.disabled) {
          const dir = moveBtn.dataset.action === 'obj-up' ? +1 : -1;
          this.moveObject(objId, dir);
          return;
        }

        // Si on clique sur l'œil, on bascule la visibilité au lieu de sélectionner
        const eyeBtn = e.target.closest('[data-action="toggle-obj-visible"]');
        if (eyeBtn) {
          this._toggleObjectVisibility(objId, layerId);
          return;
        }

        // --- Ctrl+clic (ou Cmd+clic sur Mac) = multi-sélection ---
        if (e.ctrlKey || e.metaKey) {
          if (this._multiSelection.has(objId)) {
            this._multiSelection.delete(objId);
          } else {
            this._multiSelection.add(objId);
          }
          // On garde selectedObjectId sur le dernier cliqué simple
          // (ou null si on vient de le retirer). Pas de changement
          // du calque actif ici : l'utilisateur peut sélectionner
          // dans plusieurs calques en même temps.
          this.render(this.store.getState());
          return;
        }

        // --- Clic simple : sélection exclusive ---
        this._multiSelection.clear();
        if (this.currentLayerId !== layerId) {
          this.currentLayerId = layerId;
        }
        this.selectObject(objId);
      });
    });
    
    
    // Drag & drop des objets de calque
    this.layersListEl.querySelectorAll('.comp-layer-obj').forEach(objEl => {
      objEl.setAttribute('draggable', 'true');

      objEl.addEventListener('dragstart', (e) => {
        e.stopPropagation();
        this._dragObjectId = objEl.dataset.objId;
        this._dropObjectLayerId = objEl.dataset.layerId;
        objEl.classList.add('dragging-obj');

        // Multi-drag : si l'objet dragué fait partie de la multi-
        // sélection, on transporte TOUS les objets sélectionnés.
        // Sinon, drag simple (comportement actuel).
        if (this._multiSelection.has(this._dragObjectId) && this._multiSelection.size > 1) {
          this._dragObjectIds = Array.from(this._multiSelection);
          // Feedback visuel : on atténue aussi les autres objets
          // sélectionnés pendant le drag (pas seulement celui
          // sous le curseur).
          this.layersListEl.querySelectorAll('.comp-layer-obj').forEach(el => {
            if (this._multiSelection.has(el.dataset.objId)) {
              el.classList.add('dragging-obj');
            }
          });
        } else {
          this._dragObjectIds = [this._dragObjectId];
        }

               if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', this._dragObjectId);

          // --- Ghost = clone DOM avec fond rendu transparent ---
          //
          // Pourquoi PAS un canvas (essayé, ne marche pas sur Firefox) :
          // Firefox COMPOSE les canvas transparents sur du BLANC lors
          // du setDragImage. Un canvas vierge devient une étiquette
          // blanche opaque, ce qui masque la ligne d'insertion.
          //
          // Pourquoi PAS un clone avec juste opacity: 0.5 :
          // Firefox capture l'apparence du clone AVANT que son
          // opacity CSS ne s'applique et lui applique sa PROPRE
          // translucidité interne (0.5). Résultat : fond à 50 %
          // toujours visible, masquant la ligne.
          //
          // La solution qui marche :
          //   1. Clone l'élément, et force background/border/box-shadow
          //      à TRANSPARENT via setProperty(..., 'important') — le
          //      !important est indispensable pour battre les règles
          //      du thème Wonton (.comp-layer-obj { background: ... }).
          //   2. Passer ce clone à setDragImage. Firefox applique sa
          //      translucidité 0.5 sur le clone SANS FOND → on obtient
          //      texte + icône à 50 %, et la ligne passe à travers.
          const rect = objEl.getBoundingClientRect();
          const clone = objEl.cloneNode(true);
          clone.classList.remove('dragging-obj');
          clone.style.cssText = `
            position: fixed;
            top: -1000px;
            left: -1000px;
            width: ${rect.width}px;
            height: ${rect.height}px;
            margin: 0;
            pointer-events: none;
            color: #ffffff;
            text-shadow: 0 1px 2px rgba(0, 0, 0, 0.9);
          `;
          // Nettoyage en cascade : on force background/border/
          // box-shadow/appearance à transparent/none sur le CLONE
          // ET sur TOUS ses descendants.
          //
          // Pourquoi les descendants : le clone contient un
          // <button class="comp-layer-obj-eye"> (l'icône 👁) dont
          // le rendu natif Firefox réimpose parfois un fond gris
          // clair au moment de la capture setDragImage, même si
          // le CSS déclare background: transparent. Il faut donc
          // forcer appearance: none ET background: transparent
          // avec !important sur CHAQUE élément interne.
          const killBackground = (el) => {
            el.style.setProperty('background', 'transparent', 'important');
            el.style.setProperty('background-color', 'transparent', 'important');
            el.style.setProperty('background-image', 'none', 'important');
            el.style.setProperty('border', 'none', 'important');
            el.style.setProperty('box-shadow', 'none', 'important');
            el.style.setProperty('appearance', 'none', 'important');
            el.style.setProperty('-webkit-appearance', 'none', 'important');
            el.style.setProperty('-moz-appearance', 'none', 'important');
          };
          killBackground(clone);
          clone.querySelectorAll('*').forEach(killBackground);
          document.body.appendChild(clone);

          const offsetX = e.clientX - rect.left;
          const offsetY = e.clientY - rect.top;
          e.dataTransfer.setDragImage(clone, offsetX, offsetY);

          // Nettoyage après que le navigateur a capturé l'image
          // (setDragImage est synchrone).
          setTimeout(() => clone.remove(), 0);
        }
      });

      objEl.addEventListener('dragend', () => {
        this._dragObjectId = null;
        this._dragObjectIds = null;
        this._dropTargetObjectId = null;
        this._dropObjectPosition = null;
        this._dropObjectLayerId = null;
        // Retire la classe "dragging-obj" de TOUS les objets
        // (multi-sélection incluait plusieurs éléments).
        this.layersListEl.querySelectorAll('.dragging-obj').forEach(el => {
          el.classList.remove('dragging-obj');
        });
        this._clearDropIndicators();
      });

      objEl.addEventListener('dragover', (e) => {
        if (!this._dragObjectId) return;
        // Ne pas drag sur soi-même
        if (objEl.dataset.objId === this._dragObjectId) return;
        // Ne pas drag entre calques différents
        if (objEl.dataset.layerId !== this._dropObjectLayerId) return;

        e.preventDefault();
        e.stopPropagation();
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';

        const rect = objEl.getBoundingClientRect();
        const middleY = rect.top + rect.height / 2;
        const position = e.clientY < middleY ? 'above' : 'below';

        this._clearDropIndicators();
        this._dropTargetObjectId = objEl.dataset.objId;
        this._dropObjectPosition = position;
        objEl.classList.add(position === 'above' ? 'drop-above-obj' : 'drop-below-obj');
      });

      objEl.addEventListener('dragleave', (e) => {
        if (e.target === objEl) {
          objEl.classList.remove('drop-above-obj', 'drop-below-obj');
        }
      });

      objEl.addEventListener('drop', (e) => {
        e.preventDefault();
        e.stopPropagation();

        const dragObjectId = this._dragObjectId || e.dataTransfer?.getData('text/plain');
        const targetObjectId = objEl.dataset.objId;
        const position = this._dropObjectPosition;

        this._dragObjectId = null;
        this._dropTargetObjectId = null;
        this._dropObjectPosition = null;
        this._dropObjectLayerId = null;
        objEl.classList.remove('dragging-obj');
        this._clearDropIndicators();

        if (!dragObjectId || !targetObjectId || dragObjectId === targetObjectId) return;

        this.moveObjectToPosition(dragObjectId, targetObjectId, position || 'above');
      });
    });

    // Drag & drop des calques
    this.layersListEl.querySelectorAll('.comp-layer-item').forEach(item => {
      item.setAttribute('draggable', 'true');

       item.addEventListener('dragstart', (e) => {
        if (e.target.closest('button')) { e.preventDefault(); return; }
        if (e.target.tagName === 'INPUT') { e.preventDefault(); return; }

        this._dragLayerId = item.dataset.layerId;
        item.classList.add('dragging');
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', this._dragLayerId);
          // Même neutralisation de la ghost image que pour les
          // objets de calque (cf. plus haut).
          const blankDragImg = document.createElement('canvas');
          blankDragImg.width = 1;
          blankDragImg.height = 1;
          e.dataTransfer.setDragImage(blankDragImg, 0, 0);
        }
      });

      item.addEventListener('dragend', () => {
        this._dragLayerId = null;
        this._dropTargetLayerId = null;
        this._dropPosition = null;
        item.classList.remove('dragging');
        this._clearDropIndicators();
      });

      item.addEventListener('dragover', (e) => {
        if (!this._dragLayerId) return;
        if (item.dataset.layerId === this._dragLayerId) return;
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';

        const rect = item.getBoundingClientRect();
        const middleY = rect.top + rect.height / 2;
        const position = e.clientY < middleY ? 'above' : 'below';

        this._clearDropIndicators();
        this._dropTargetLayerId = item.dataset.layerId;
        this._dropPosition = position;
        item.classList.add(position === 'above' ? 'drop-above' : 'drop-below');
      });

      item.addEventListener('dragleave', (e) => {
        if (e.target === item) {
          item.classList.remove('drop-above', 'drop-below');
        }
      });

      // --- Dragover : autoriser le drop d'un OBJET sur un calque ---
      // (en plus du drop d'un CALQUE sur un calque, géré plus haut).
      item.addEventListener('dragover', (e) => {
        if (this._dragObjectId) {
          // Drag d'objet : on autorise le drop sur N'IMPORTE quel
          // calque (y compris celui d'origine : l'objet sera alors
          // simplement réinséré en fin de pile).
          e.preventDefault();
          e.stopPropagation();
          if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
          item.classList.add('drop-layer-hover');
          return;
        }
        // Sinon, le comportement existant pour le drag de calque
        // s'applique (géré par le handler en amont dans le forEach).
      });

      item.addEventListener('dragleave', (e) => {
        if (e.target === item) {
          item.classList.remove('drop-layer-hover');
        }
      });

      item.addEventListener('drop', (e) => {
        // --- Cas 1 : drop d'un ou plusieurs OBJETS sur un calque ---
        if (this._dragObjectId) {
          e.preventDefault();
          e.stopPropagation();

          const targetLayerId = item.dataset.layerId;
          const idsToMove = this._dragObjectIds || [this._dragObjectId];

          // Nettoyage des états de drag
          this._dragObjectId = null;
          this._dragObjectIds = null;
          this._dropTargetObjectId = null;
          this._dropObjectPosition = null;
          this._dropObjectLayerId = null;
          this.layersListEl.querySelectorAll('.dragging-obj, .drop-layer-hover').forEach(el => {
            el.classList.remove('dragging-obj', 'drop-layer-hover');
          });
          this._clearDropIndicators();

          this.moveObjectsToLayer(idsToMove, targetLayerId);
          return;
        }

        // --- Cas 2 : drop d'un CALQUE sur un calque (comportement actuel) ---
        e.preventDefault();
        e.stopPropagation();

        const dragLayerId = this._dragLayerId || e.dataTransfer?.getData('text/plain');
        const targetLayerId = item.dataset.layerId;
        const position = this._dropPosition;

        this._dragLayerId = null;
        this._dropTargetLayerId = null;
        this._dropPosition = null;
        item.classList.remove('dragging');
        this._clearDropIndicators();

        if (!dragLayerId || !targetLayerId || dragLayerId === targetLayerId) return;

        this.moveLayerToPosition(dragLayerId, targetLayerId, position || 'above');
      });
    });
  },

    // ----------------------------------------------------------
  // Retire les indicateurs visuels de drop (calques et objets)
  // ----------------------------------------------------------
  _clearDropIndicators() {
    if (!this.layersListEl) return;
    this.layersListEl.querySelectorAll(
      '.drop-above, .drop-below, .drop-above-obj, .drop-below-obj'
    ).forEach(el => {
      el.classList.remove('drop-above', 'drop-below', 'drop-above-obj', 'drop-below-obj');
    });
  },

  // ----------------------------------------------------------
  // Déplie / replie un calque dans la liste
  // ----------------------------------------------------------
  toggleLayerExpand(layerId) {
    if (this._expandedLayers.has(layerId)) {
      this._expandedLayers.delete(layerId);
    } else {
      this._expandedLayers.add(layerId);
    }
    this.render(this.store.getState());
  },
  // ----------------------------------------------------------
  // Afficher / masquer un calque
  // ----------------------------------------------------------
  toggleLayerVisible(layerId) {
    const c = this.store.getCase(this.currentCaseId);
    if (!c) return;
    const layer = c.layers.find(l => l.id === layerId);
    if (!layer) return;

    this._pushHistory();
    this.store.update(() => {
      layer.visible = (layer.visible === false) ? true : false;
      c.modified = true;
    });
    this.render(this.store.getState());
  },
  
    // ----------------------------------------------------------
  // Cache / affiche un OBJET (bouton œil de la liste dépliée)
  // ----------------------------------------------------------
  _toggleObjectVisibility(objId, layerId) {
    const c = this.store.getCase(this.currentCaseId);
    if (!c) {
      console.warn('[comp] _toggleObjectVisibility : aucune case ouverte');
      return;
    }
    const layer = c.layers.find(l => l.id === layerId);
    if (!layer) {
      console.warn('[comp] _toggleObjectVisibility : calque introuvable', layerId);
      return;
    }
    const obj = (layer.objects || []).find(o => o.id === objId);
    if (!obj) {
      console.warn('[comp] _toggleObjectVisibility : objet introuvable', objId);
      return;
    }

    // Normalise : un objet sans propriété `visible` est considéré visible.
    const wasVisible = (obj.visible !== false);
    const newVisible = !wasVisible;

    this._pushHistory();

    this.store.update(() => {
      obj.visible = newVisible;
      c.modified = true;
    });

    if (!newVisible && this.selectedObjectId === objId) {
      this.selectedObjectId = null;
    }

    this.render(this.store.getState());
  },

  // ----------------------------------------------------------
  // Ajuste la case pour épouser exactement l'image sélectionnée.
  // - Calcule la zone VISIBLE de l'image (en tenant compte de
  //   preserveAspectRatio="meet" qui peut laisser du letterbox).
  // - Repositionne l'image à (0, 0) avec la taille visible.
  // - Translate tous les autres objets de la case pour qu'ils
  //   gardent leur position visuelle à l'écran.
  // - Force la forme de la case en rectangle (arc, sculpture
  //   et polygone perdus, c'est voulu).
  // ----------------------------------------------------------
  _fitCaseToImage(objId) {
    const found = this._findObject(objId);
    if (!found) return;
    const obj = found.obj;
    if (obj.type !== 'image') return;
    if (obj.rotation) return;

    const c = this.store.getCase(this.currentCaseId);
    if (!c) return;

    const asset = this.store.getAsset(obj.assetId);
    if (!asset || !asset.currentSrc) return;

    const img = new Image();
    img.onload = () => {
      const nw = img.naturalWidth || 1;
      const nh = img.naturalHeight || 1;
      const imgRatio = nw / nh;
      const boxRatio = obj.w / obj.h;

      // Zone visible de l'image dans sa boîte (avec preserveAspectRatio meet)
      let visW, visH, visX, visY;
      if (imgRatio > boxRatio) {
        // Image plus large : limitée par la largeur, letterbox haut/bas
        visW = obj.w;
        visH = obj.w / imgRatio;
        visX = 0;
        visY = (obj.h - visH) / 2;
      } else if (imgRatio < boxRatio) {
        // Image plus haute : limitée par la hauteur, letterbox gauche/droite
        visH = obj.h;
        visW = obj.h * imgRatio;
        visX = (obj.w - visW) / 2;
        visY = 0;
      } else {
        visW = obj.w;
        visH = obj.h;
        visX = 0;
        visY = 0;
      }

      // Position page de la nouvelle case = position page du coin
      // haut-gauche de la zone visible de l'image.
      const newPageX = c.x + obj.x + visX;
      const newPageY = c.y + obj.y + visY;

      // Décalage local à appliquer aux autres objets pour qu'ils
      // gardent leur position visuelle (l'image va passer à 0,0).
      const dx = obj.x + visX;
      const dy = obj.y + visY;

      this._pushHistory();
      this.store.update(() => {
        // 1. Repositionner tous les objets (sauf l'image cible)
        for (const l of c.layers) {
          for (const o of l.objects) {
            if (o.id === obj.id) continue;
            if (o.type === 'image' || o.type === 'bubble' || o.type === 'text') {
              o.x -= dx;
              o.y -= dy;
            } else if (o.type === 'shape') {
              o.x1 -= dx;
              o.y1 -= dy;
              o.x2 -= dx;
              o.y2 -= dy;
            } else if (o.type === 'stroke') {
              o.points = o.points.map(p => ({ x: p.x - dx, y: p.y - dy }));
            }
          }
        }

        // 2. Repositionner l'image cible à 0,0 avec la taille visible
        obj.x = 0;
        obj.y = 0;
        obj.w = visW;
        obj.h = visH;

        // 3. Agrandir / déplacer la case pour épouser l'image
        c.x = Math.round(newPageX);
        c.y = Math.round(newPageY);
        c.w = Math.round(visW);
        c.h = Math.round(visH);

        // 4. Forcer la forme rectangulaire
        c.shape = { type: 'rect', smoothness: 0 };
        delete c.arc;
        delete c._originalShape;

        c.modified = true;
      });

      this.render(this.store.getState());
    };
    img.onerror = () => {
      console.warn('[comp] impossible de charger l\'image pour ajuster la case');
    };
    img.src = asset.currentSrc;
  },
  // ----------------------------------------------------------
  // Découpe l'image sélectionnée selon la forme exacte de la
  // case, crée un nouvel asset PNG dans la Bibliothèque, et
  // remplace l'image dans la case par cette version découpée
  // (positionnée à 0,0 aux dimensions de la case).
  // Fonctionne pour toutes les formes : rect, rect arrondi,
  // ovale, arc, polygone sculpté avec adoucissement.
  // ----------------------------------------------------------
  _adjustImageToCase(objId) {
    const found = this._findObject(objId);
    if (!found) return;
    const obj = found.obj;
    if (obj.type !== 'image') return;
    if (obj.rotation && Math.abs(obj.rotation) > 0.001) return;

    const c = this.store.getCase(this.currentCaseId);
    if (!c) return;

    const asset = this.store.getAsset(obj.assetId);
    if (!asset || !asset.currentSrc) return;

    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      const nW = img.naturalWidth || 1;
      const nH = img.naturalHeight || 1;

      // Zone visible de l'image dans sa boîte obj.w × obj.h
      // (avec preserveAspectRatio="xMidYMid meet")
      const imgRatio = nW / nH;
      const boxRatio = obj.w / obj.h;
      let rW, rH, rX, rY;
      if (imgRatio > boxRatio) {
        rW = obj.w; rH = obj.w / imgRatio;
        rX = 0; rY = (obj.h - rH) / 2;
      } else if (imgRatio < boxRatio) {
        rH = obj.h; rW = obj.h * imgRatio;
        rX = (obj.w - rW) / 2; rY = 0;
      } else {
        rW = obj.w; rH = obj.h; rX = 0; rY = 0;
      }

      const canvas = document.createElement('canvas');
      canvas.width = c.w;
      canvas.height = c.h;
      const ctx = canvas.getContext('2d');

      // Clip à la forme exacte de la case
      const pathD = this._buildCasePathD(c);
      const svgPath = new Path2D(pathD);
      ctx.save();
      ctx.clip(svgPath);

      // Dessine l'image en tenant compte du flip éventuel
      const drawX = obj.x + rX;
      const drawY = obj.y + rY;

      if (obj.flipH && obj.flipV) {
        ctx.translate(drawX + rW, drawY + rH);
        ctx.scale(-1, -1);
        ctx.drawImage(img, 0, 0, rW, rH);
      } else if (obj.flipH) {
        ctx.translate(drawX + rW, drawY);
        ctx.scale(-1, 1);
        ctx.drawImage(img, 0, 0, rW, rH);
      } else if (obj.flipV) {
        ctx.translate(drawX, drawY + rH);
        ctx.scale(1, -1);
        ctx.drawImage(img, 0, 0, rW, rH);
      } else {
        ctx.drawImage(img, drawX, drawY, rW, rH);
      }
      ctx.restore();

      canvas.toBlob((blob) => {
        if (!blob) {
          console.error('[comp] toBlob a échoué');
          alert('Impossible de générer l\'image découpée.');
          return;
        }

        const src = URL.createObjectURL(blob);

        // Nom unique dans la Bibliothèque
        const baseName = (asset.name || 'image') + '_decoupee';
        let newName = baseName;
        let i = 2;
        while (this.store.getState().assets.some(a => a.name === newName)) {
          newName = baseName + '_' + i;
          i++;
        }

        const newAssetId = crypto.randomUUID();
        const newAsset = {
          id: newAssetId,
          name: newName,
          genre: asset.genre ?? null,
          tags: [],
          src: src,
          currentSrc: src,
          variantOf: asset.id,
          variants: [],
          usageCount: 0,
          source: 'crop-case',
          created: Date.now(),
          modified: Date.now()
        };

        this._pushHistory();
        this.store.update(s => {
       
          // Auto-classement : les images créées dans Comp vont dans
          // la boîte "Créées pour l'histoire".
          const auto = s.boxes?.find(b => b.type === 'auto');
          if (auto) newAsset.boxId = auto.id;
          s.assets.push(newAsset);

          const cc = this.store.getCase(this.currentCaseId);
          if (!cc) return;

          // Retrouve l'objet (nouvelle référence après mutation)
          let targetObj = null;
          for (const layer of cc.layers || []) {
            const o = (layer.objects || []).find(x => x.id === objId);
            if (o) { targetObj = o; break; }
          }
          if (!targetObj) return;

          targetObj.assetId = newAssetId;
          targetObj.x = 0;
          targetObj.y = 0;
          targetObj.w = cc.w;
          targetObj.h = cc.h;
          targetObj.inlineSrc = null;
          // Le flip est désormais baké dans les pixels
          targetObj.flipH = false;
          targetObj.flipV = false;

          cc.modified = true;
        });

        console.log('[comp] image découpée :', newName);
        this.render(this.store.getState());
      }, 'image/png');
    };
    img.onerror = () => {
      console.error('[comp] impossible de charger l\'image');
      alert('Impossible de charger l\'image.');
    };
    img.src = asset.currentSrc;
  },
     // ----------------------------------------------------------
  // Agrandit la case de 5 px de marge autour de l'image.
  // - Recadre la boîte image sur la zone visible (élimine le
  //   letterboxing dû à preserveAspectRatio="meet")
  // - Agrandit la case de 5 px dans chaque direction
  // - Décale l'image dans le nouveau repère
  // - Met à l'échelle les points de sculpture (sinon le polygone
  //   reste figé et se décale par rapport à l'image)
  // ----------------------------------------------------------
  _addMarginToImage(objId) {
    const found = this._findObject(objId);
    if (!found) return;
    const obj = found.obj;
    if (obj.type !== 'image') return;
    if (obj.rotation) return;

    const c = this.store.getCase(this.currentCaseId);
    if (!c) return;

    const asset = this.store.getAsset(obj.assetId);
    if (!asset || !asset.currentSrc) return;

    const img = new Image();
    img.onload = () => {
      const nW = img.naturalWidth || 1;
      const nH = img.naturalHeight || 1;
      const imgRatio = nW / nH;
      const boxRatio = obj.w / obj.h;

      // Zone visible de l'image dans sa boîte (avec meet)
      let visW, visH;
      if (imgRatio > boxRatio) {
        visW = obj.w;
        visH = obj.w / imgRatio;
      } else if (imgRatio < boxRatio) {
        visH = obj.h;
        visW = obj.h * imgRatio;
      } else {
        visW = obj.w;
        visH = obj.h;
      }

      const step = 5;

      this._pushHistory();
      this.store.update(() => {
        const cc = this.store.getCase(this.currentCaseId);
        if (!cc) return;

        let targetObj = null;
        for (const layer of cc.layers || []) {
          const o = (layer.objects || []).find(x => x.id === objId);
          if (o) { targetObj = o; break; }
        }
        if (!targetObj) return;

        const oldW = cc.w;
        const oldH = cc.h;

        // 1. Recadrer la boîte image sur la zone visible, centrée
        targetObj.w = Math.round(visW);
        targetObj.h = Math.round(visH);
        targetObj.x = Math.round((oldW - targetObj.w) / 2);
        targetObj.y = Math.round((oldH - targetObj.h) / 2);

        // 2. Agrandir la case de 5 px dans chaque direction
        cc.x -= step;
        cc.y -= step;
        cc.w += step * 2;
        cc.h += step * 2;

        // 3. Décaler l'image dans le nouveau repère
        targetObj.x += step;
        targetObj.y += step;

        // 4. Adapter les points de sculpture : les mettre à l'échelle
        //    pour qu'ils remplissent le nouveau bounding box.
        if (cc.shape?.points && cc.shape.points.length >= 3) {
          const sx = oldW > 0 ? cc.w / oldW : 1;
          const sy = oldH > 0 ? cc.h / oldH : 1;
          cc.shape.points = cc.shape.points.map(p => ({
            x: Math.round(p.x * sx),
            y: Math.round(p.y * sy)
          }));
        }

        cc.modified = true;
      });

      this.render(this.store.getState());
    };
    img.onerror = () => {
      console.warn('[comp] impossible de charger l\'image pour ajouter une marge');
    };
    img.src = asset.currentSrc;
  },
  // ----------------------------------------------------------
  // Ouvre une image dans l'espace Retouche avec un guide montrant
  // la portion visible dans la case actuelle.
  // Si la rotation n'est pas nulle OU que la forme de la case
  // n'est pas rectangulaire, on ouvre quand même mais sans guide.
  // ----------------------------------------------------------
  _openImageInRetouche(objId) {
    const found = this._findObject(objId);
    if (!found) return;
    const obj = found.obj;
    if (obj.type !== 'image') return;
    const c = this.store.getCase(this.currentCaseId);
    if (!c) return;
    const asset = this.store.getAsset(obj.assetId);
    if (!asset || !asset.currentSrc) return;

    const shapeOK = !c.shape || c.shape.type === 'rect' || c.shape.type === 'polygon';
    const rotOK = !obj.rotation || Math.abs(obj.rotation) < 0.001;

    const emit = (guide) => {
      this.eventBus.emit('retouche:open-request', {
        assetId: obj.assetId,
        guide: guide || null,
        source: 'Comp',
        // Infos d'origine : Retouche s'en servira pour mettre à jour
        // cet objet si l'image est modifiée puis sauvegardée.
        caseId: this.currentCaseId,
        objectId: objId
      });
    };

    if (!shapeOK || !rotOK) {
      emit(null);
      return;
    }

    const img = new Image();
    img.onload = () => {
      const nW = img.naturalWidth || 1;
      const nH = img.naturalHeight || 1;
      const guide = this._computeGuideForImage(obj, c, nW, nH);
      emit(guide);
    };
    img.onerror = () => emit(null);
    img.src = asset.currentSrc;
  },

  // ----------------------------------------------------------
  // Calcule la portion de l'image (en px natifs) qui est
  // effectivement visible dans la case.
  // Retourne { x, y, w, h } ou null si aucun recouvrement.
  // ----------------------------------------------------------
    _computeGuideForImage(obj, c, nW, nH) {
    const shapeType = c.shape?.type || 'rect';
    const hasPolygonPoints = c.shape?.points && c.shape.points.length >= 3;
    if (shapeType !== 'rect' && !hasPolygonPoints) return null;

    const imgRatio = nW / nH;
    const boxRatio = obj.w / obj.h;
    let renderedW, renderedH, offsetX, offsetY;
    if (obj.stretched) {
      renderedW = obj.w;
      renderedH = obj.h;
      offsetX = 0;
      offsetY = 0;
    } else if (imgRatio > boxRatio) {
      renderedW = obj.w;
      renderedH = obj.w / imgRatio;
      offsetX = 0;
      offsetY = (obj.h - renderedH) / 2;
    } else if (imgRatio < boxRatio) {
      renderedH = obj.h;
      renderedW = obj.h * imgRatio;
      offsetX = (obj.w - renderedW) / 2;
      offsetY = 0;
    } else {
      renderedW = obj.w;
      renderedH = obj.h;
      offsetX = 0;
      offsetY = 0;
    }

    const visX = obj.x + offsetX;
    const visY = obj.y + offsetY;

    if (hasPolygonPoints) {
      const pts = c.shape.points.map(p => {
        let nx = (p.x - visX) / renderedW * nW;
        let ny = (p.y - visY) / renderedH * nH;
        if (obj.flipH) nx = nW - nx;
        if (obj.flipV) ny = nH - ny;
        return { x: nx, y: ny };
      });
      return { type: 'polygon', points: pts };
    }

    const ix = Math.max(visX, 0);
    const iy = Math.max(visY, 0);
    const ix2 = Math.min(visX + renderedW, c.w);
    const iy2 = Math.min(visY + renderedH, c.h);
    if (ix2 <= ix || iy2 <= iy) return null;

    const nx = (ix - visX) / renderedW * nW;
    const ny = (iy - visY) / renderedH * nH;
    const nw = (ix2 - ix) / renderedW * nW;
    const nh = (iy2 - iy) / renderedH * nH;

    let gx = nx, gy = ny, gw = nw, gh = nh;
    if (obj.flipH) gx = nW - nx - nw;
    if (obj.flipV) gy = nH - ny - nh;

    return { type: 'rect', x: gx, y: gy, w: gw, h: gh };
  },
  
    // ----------------------------------------------------------
  // Panneau de style commun pour la sélection multiple.
  // Affiche uniquement les propriétés qui s'appliquent à au moins
  // un objet de la sélection. Chaque contrôle modifie en temps
  // réel tous les objets compatibles.
  // ----------------------------------------------------------
    _renderMultiSelectProps() {
    const c = this.store.getCase(this.currentCaseId);
    if (!c) return;

    const allObjs = [];
    for (const layer of c.layers || []) {
      for (const obj of (layer.objects || [])) {
        if (this._multiSelection.has(obj.id)) {
          allObjs.push(obj);
        }
      }
    }

    if (allObjs.length === 0) {
      this.propsEl.innerHTML = `<p style="font-size:12px;color:#888;font-style:italic;">Aucun objet sélectionné.</p>`;
      return;
    }

    const hasOpacity    = allObjs.some(o => o.opacity !== undefined) || allObjs.length > 0; // tous types
    const hasRotation   = allObjs.length > 0; // tous types
    const hasStrokeColor = allObjs.some(o =>
      o.type === 'shape' || o.type === 'stroke' ||
      o.type === 'bubble' || o.type === 'emanata'
    );
    const hasFillColor = allObjs.some(o =>
      o.type === 'shape' || o.type === 'bubble' || o.type === 'emanata'
    );
    const hasLineWidth = allObjs.some(o =>
      o.type === 'shape' || o.type === 'stroke' ||
      o.type === 'bubble' || o.type === 'emanata'
    );
    const hasBlur = allObjs.some(o =>
      o.type === 'shape' || o.type === 'stroke'
    );

    const firstWith = (pred, getter, fallback) => {
      for (const o of allObjs) {
        if (pred(o)) return getter(o);
      }
      return fallback;
    };

    const opacityVal = Math.round((firstWith(
      o => o.opacity !== undefined,
      o => o.opacity,
      1
    )) * 100);

    const rotationVal = firstWith(
      o => o.rotation !== undefined,
      o => o.rotation || 0,
      0
    );

    const strokeColorVal = firstWith(
      o => o.type === 'shape' || o.type === 'stroke',
      o => o.color || '#1e1e2e',
      firstWith(
        o => o.type === 'bubble' || o.type === 'emanata',
        o => o.strokeColor || '#1e1e2e',
        '#1e1e2e'
      )
    );

    const fillColorVal = firstWith(
      o => o.type === 'shape',
      o => (o.fill && o.fill !== 'none') ? o.fill : '#ffffff',
      firstWith(
        o => o.type === 'bubble' || o.type === 'emanata',
        o => o.fillColor || '#ffffff',
        '#ffffff'
      )
    );

    const fillableObjs = allObjs.filter(o =>
      o.type === 'shape' || o.type === 'bubble' || o.type === 'emanata'
    );
    const allFillTransparent = fillableObjs.length > 0 && fillableObjs.every(o => {
      if (o.type === 'shape') return !o.fill || o.fill === 'none';
      return !!o.fillTransparent;
    });

    const lineWidthVal = firstWith(
      o => o.type === 'shape' || o.type === 'stroke',
      o => o.width || 2,
      firstWith(
        o => o.type === 'bubble' || o.type === 'emanata',
        o => o.lineWidth || 2,
        2
      )
    );

    const blurVal = firstWith(
      o => o.type === 'shape' || o.type === 'stroke',
      o => o.blur || 0,
      0
    );

    this.propsEl.innerHTML = `
      <p style="font-size:12px;color:#3b82f6;font-weight:600;margin-bottom:10px;">
        ${allObjs.length} objet${allObjs.length > 1 ? 's' : ''} sélectionné${allObjs.length > 1 ? 's' : ''}
      </p>

      ${hasOpacity ? `
      <div class="prop-row" style="gap:4px;">
        <label title="Opacité" style="order:0;min-width:20px;">◐</label>
        <input type="range" id="multi-opacity" class="comp-slider-sm" min="0" max="100" step="1" value="${opacityVal}" style="order:1;flex:1;min-width:0;">
        <span class="unit" id="multi-opacity-val" style="order:2;">${opacityVal}</span>
      </div>
      ` : ''}

      ${hasRotation ? `
      <div class="prop-row" style="gap:4px;">
        <label title="Rotation" style="order:0;min-width:20px;">↻</label>
        <input type="range" id="multi-rotation" class="comp-slider-sm" min="0" max="360" step="1" value="${rotationVal}" style="order:1;flex:1;min-width:0;">
        <span class="unit" id="multi-rotation-val" style="order:2;">${rotationVal}°</span>
      </div>
      ` : ''}

      ${hasStrokeColor ? `
      <div class="prop-row">
        <label title="Couleur du trait">●</label>
        <input type="color" id="multi-strokecolor" value="${strokeColorVal}" style="flex:1;padding:2px;height:28px;">
      </div>
      ` : ''}

      ${hasFillColor ? `
      <div class="prop-row">
        <label title="Couleur de remplissage">○</label>
        <input type="color" id="multi-fillcolor" value="${fillColorVal}" style="flex:1;padding:2px;height:28px;" ${allFillTransparent ? 'disabled' : ''}>
        <label style="font-size:11px;display:flex;align-items:center;gap:4px;flex-shrink:0;">
          <input type="checkbox" id="multi-filltransparent" ${allFillTransparent ? 'checked' : ''}> trans.
        </label>
      </div>
      ` : ''}

      ${hasLineWidth ? `
      <div class="prop-row">
        <label title="Épaisseur du trait">▬</label>
        <input type="number" id="multi-linewidth" min="1" max="50" step="0.5" value="${lineWidthVal}" style="width:56px;padding:3px 6px;font-size:12px;border:1px solid #dcdce0;border-radius:4px;">
      </div>
      ` : ''}

      ${hasBlur ? `
      <div class="prop-row" style="gap:4px;">
        <label title="Flou" style="order:0;min-width:20px;">≋</label>
        <input type="range" id="multi-blur" class="comp-slider-sm" min="0" max="100" step="0.5" value="${blurVal}" style="order:1;flex:1;min-width:0;">
        <span class="unit" id="multi-blur-val" style="order:2;">${blurVal}</span>
      </div>
      ` : ''}

      <p style="font-size:11px;color:#888;font-style:italic;margin-top:14px;">
        Les modifications s'appliquent à tous les objets compatibles de la sélection.
      </p>
    `;

    // Met à jour le SVG pour chaque objet modifié, SANS re-render du panneau.
    const refreshObjs = (objs) => {
      for (const o of objs) {
        this._quickUpdateBubble(o);
      }
      this.store.update(() => {}, { silent: true });
    };

    // --- Opacité ---
    const opInput = this.propsEl.querySelector('#multi-opacity');
    if (opInput) {
      const lbl = this.propsEl.querySelector('#multi-opacity-val');
      let pushedThisSession = false;
      opInput.addEventListener('mousedown', () => { pushedThisSession = false; });
      opInput.addEventListener('input', (e) => {
        if (!pushedThisSession) { this._pushHistory(); pushedThisSession = true; }
        const v = +e.target.value;
        if (lbl) lbl.textContent = v;
        for (const o of allObjs) o.opacity = v / 100;
        refreshObjs(allObjs);
      });
      opInput.addEventListener('change', () => {
        this.store.update(() => { c.modified = true; });
      });
    }

    // --- Rotation ---
    const rotInput = this.propsEl.querySelector('#multi-rotation');
    if (rotInput) {
      const lbl = this.propsEl.querySelector('#multi-rotation-val');
      let pushedThisSession = false;
      rotInput.addEventListener('mousedown', () => { pushedThisSession = false; });
      rotInput.addEventListener('input', (e) => {
        if (!pushedThisSession) { this._pushHistory(); pushedThisSession = true; }
        const v = +e.target.value;
        if (lbl) lbl.textContent = v + '°';
        for (const o of allObjs) o.rotation = v;
        refreshObjs(allObjs);
      });
      rotInput.addEventListener('change', () => {
        this.store.update(() => { c.modified = true; });
      });
    }

    // --- Couleur du trait ---
    const strokeInput = this.propsEl.querySelector('#multi-strokecolor');
    if (strokeInput) {
      let pushedThisSession = false;
      strokeInput.addEventListener('mousedown', () => { pushedThisSession = false; });
      strokeInput.addEventListener('input', (e) => {
        if (!pushedThisSession) { this._pushHistory(); pushedThisSession = true; }
        const v = e.target.value;
        const affected = [];
        for (const o of allObjs) {
          if (o.type === 'shape' || o.type === 'stroke') {
            o.color = v; affected.push(o);
          } else if (o.type === 'bubble' || o.type === 'emanata') {
            o.strokeColor = v; affected.push(o);
          }
        }
        refreshObjs(affected);
      });
      strokeInput.addEventListener('change', () => {
        this.store.update(() => { c.modified = true; });
      });
    }

    // --- Couleur de remplissage ---
    const fillInput = this.propsEl.querySelector('#multi-fillcolor');
    if (fillInput) {
      let pushedThisSession = false;
      fillInput.addEventListener('mousedown', () => { pushedThisSession = false; });
      fillInput.addEventListener('input', (e) => {
        if (!pushedThisSession) { this._pushHistory(); pushedThisSession = true; }
        const v = e.target.value;
        const affected = [];
        for (const o of allObjs) {
          if (o.type === 'shape') {
            o.fill = v; affected.push(o);
          } else if (o.type === 'bubble' || o.type === 'emanata') {
            o.fillColor = v; o.fillTransparent = false; affected.push(o);
          }
        }
        const chk = this.propsEl.querySelector('#multi-filltransparent');
        if (chk) chk.checked = false;
        if (fillInput) fillInput.disabled = false;
        refreshObjs(affected);
      });
      fillInput.addEventListener('change', () => {
        this.store.update(() => { c.modified = true; });
      });
    }

    // --- Fond transparent ---
    const transInput = this.propsEl.querySelector('#multi-filltransparent');
    if (transInput) {
      transInput.addEventListener('change', (e) => {
        this._pushHistory();
        const transparent = e.target.checked;
        const affected = [];
        for (const o of allObjs) {
          if (o.type === 'shape') {
            o.fill = transparent ? 'none' : fillColorVal;
            affected.push(o);
          } else if (o.type === 'bubble' || o.type === 'emanata') {
            o.fillTransparent = transparent;
            affected.push(o);
          }
        }
        if (fillInput) fillInput.disabled = transparent;
        refreshObjs(affected);
        this.store.update(() => { c.modified = true; });
      });
    }

    // --- Épaisseur du trait ---
    const lwInput = this.propsEl.querySelector('#multi-linewidth');
    if (lwInput) {
      lwInput.addEventListener('change', (e) => {
        this._pushHistory();
        const v = Math.max(1, +e.target.value || 1);
        const affected = [];
        for (const o of allObjs) {
          if (o.type === 'shape' || o.type === 'stroke') {
            o.width = v; affected.push(o);
          } else if (o.type === 'bubble' || o.type === 'emanata') {
            o.lineWidth = v; affected.push(o);
          }
        }
        refreshObjs(affected);
        this.store.update(() => { c.modified = true; });
      });
    }

    // --- Flou ---
    const blurInput = this.propsEl.querySelector('#multi-blur');
    if (blurInput) {
      const lbl = this.propsEl.querySelector('#multi-blur-val');
      let pushedThisSession = false;
      blurInput.addEventListener('mousedown', () => { pushedThisSession = false; });
      blurInput.addEventListener('input', (e) => {
        if (!pushedThisSession) { this._pushHistory(); pushedThisSession = true; }
        const v = +e.target.value;
        if (lbl) lbl.textContent = v;
        const affected = [];
        for (const o of allObjs) {
          if (o.type === 'shape' || o.type === 'stroke') {
            o.blur = v; affected.push(o);
          }
        }
        refreshObjs(affected);
      });
      blurInput.addEventListener('change', () => {
        this.store.update(() => { c.modified = true; });
      });
    }
  },
  // ----------------------------------------------------------
  // Propriétés de l'objet sélectionné
  // ----------------------------------------------------------
   _renderProps(c) {
    // Vide le tiroir "Outils texte" : il ne sera rempli que pour une bulle.
    if (this.textPropsEl) this.textPropsEl.innerHTML = '';

    // En mode multi-select avec au moins 1 objet : panneau dédié
    if (this._multiSelectMode && this._multiSelection.size > 0) {
      this._renderMultiSelectProps();
      return;
    }

    if (!this.selectedObjectId) {
      this.propsEl.innerHTML = `<p style="font-size:12px;color:#888;font-style:italic;">Aucun objet sélectionné.</p>`;
      return;
    }
    const found = this._findObject(this.selectedObjectId);
    if (!found) {
      this.propsEl.innerHTML = `<p style="font-size:12px;color:#888;font-style:italic;">Aucun objet sélectionné.</p>`;
      return;
    }
    const obj = found.obj;

    // ============================================================
    // BULLE
    // ============================================================
    if (obj.type === 'bubble') {
      // ============================================================
      // PARTIE 1 : "Réglages des bulles" (this.propsEl)
      // ============================================================
      this.propsEl.innerHTML = `
        <p style="font-size:12px;color:#4a4a55;margin-bottom:4px;">Bulle ${obj.shape === 'oval' ? 'ovale' : obj.shape}</p>
             ${obj.shape === 'free' ? `
        <div class="prop-row" style="gap:4px;">
          <label title="Adoucissement" style="order:0;min-width:20px;">∼</label>
          <input type="range" id="comp-bub-freesmooth" class="comp-slider-sm" min="20" max="200" step="1" value="${obj.freeSmoothness ?? 50}" style="order:1;flex:1;min-width:0;">
          <span class="unit" id="comp-bub-freesmooth-val" style="order:2;min-width:22px;">${obj.freeSmoothness ?? 50}</span>
        </div>
        ` : ''}
                ${obj.shape === 'rect' ? `
        <div class="prop-row" style="gap:4px;">
           <label title="Arrondi des coins" style="order:0;min-width:20px;">⌒</label>
          <input type="range" id="comp-bub-radius" class="comp-slider-sm" min="0" max="100" step="1" value="${obj.radius || 0}" style="order:1;flex:1;min-width:0;">
          <span class="unit" id="comp-bub-radius-val" style="order:2;min-width:22px;">${obj.radius || 0}</span>
        </div>
        ` : ''}
                        ${obj.shape === 'star' ? `
        <div class="prop-row" style="gap:4px;">
          <label title="Nombre de piquants" style="order:0;min-width:20px;">✶</label>
          <input type="range" id="comp-bub-starcount" class="comp-slider-sm" min="4" max="20" step="1" value="${obj.starCount || 10}" style="order:1;flex:1;min-width:0;">
          <span class="unit" id="comp-bub-starcount-val" style="order:2;min-width:22px;">${obj.starCount || 10}</span>
        </div>
        <div class="prop-row" style="gap:4px;">
          <label title="Profondeur des piquants" style="order:0;min-width:20px;">↕</label>
          <input type="range" id="comp-bub-stardepth" class="comp-slider-sm" min="20" max="80" step="1" value="${Math.round((obj.starDepth ?? 0.5) * 100)}" style="order:1;flex:1;min-width:0;">
          <span class="unit" id="comp-bub-stardepth-val" style="order:2;min-width:22px;">${Math.round((obj.starDepth ?? 0.5) * 100)}</span>
        </div>
        <div class="prop-row" style="gap:4px;">
          <label title="Irrégularité des piquants" style="order:0;min-width:20px;">≈</label>
          <input type="range" id="comp-bub-starjitter" class="comp-slider-sm" min="0" max="50" step="1" value="${Math.round((obj.starJitter ?? 0.3) * 100)}" style="order:1;flex:1;min-width:0;">
          <span class="unit" id="comp-bub-starjitter-val" style="order:2;min-width:22px;">${Math.round((obj.starJitter ?? 0.3) * 100)}</span>
        </div>
        ` : ''}
        <!-- Ligne unique : épaisseur + style de trait côte à côte -->
        <div class="prop-row" style="gap:6px;">
          <label title="Épaisseur du trait" style="order:0;min-width:20px;">▬</label>
          <input type="range" id="comp-bub-linewidth" class="comp-slider-sm" min="1" max="12" step="0.5" value="${obj.lineWidth ?? 2}" style="order:1;flex:0 1 80px;min-width:40px;">
          <span class="unit" id="comp-bub-linewidth-val" style="order:2;min-width:22px;">${obj.lineWidth ?? 2}</span>
          <select id="comp-bub-linestyle" style="order:3;flex:1;min-width:0;font-size:12px;max-width:110px;">             ${obj.shape === 'free' ? `
        <div class="prop-row">
          <label title="Adoucissement" style="min-width:44px;text-align:center;">∼</label>
          <input type="range" id="comp-bub-freesmooth" min="20" max="200" step="1" value="${obj.freeSmoothness ?? 50}" style="flex:1;min-width:0;">
          <span class="unit" id="comp-bub-freesmooth-val">${obj.freeSmoothness ?? 50}</span>
        </div>
        ` : ''}
                ${obj.shape === 'rect' ? `
        <div class="prop-row">
           <label title="Arrondi des coins" style="min-width:44px;text-align:center;">⌒</label>
          <input type="range" id="comp-bub-radius" min="0" max="100" step="1" value="${obj.radius || 0}" style="flex:1;min-width:0;">
          <span class="unit" id="comp-bub-radius-val">${obj.radius || 0}</span>
        </div>
        ` : ''}
                        ${obj.shape === 'star' ? `
        <div class="prop-row">
          <label title="Nombre de piquants" style="min-width:44px;text-align:center;">✶</label>
          <input type="range" id="comp-bub-starcount" min="4" max="20" step="1" value="${obj.starCount || 10}" style="flex:1;min-width:0;">
          <span class="unit" id="comp-bub-starcount-val">${obj.starCount || 10}</span>
        </div>
        <div class="prop-row">
          <label title="Profondeur des piquants" style="min-width:44px;text-align:center;">↕</label>
          <input type="range" id="comp-bub-stardepth" min="20" max="80" step="1" value="${Math.round((obj.starDepth ?? 0.5) * 100)}" style="flex:1;min-width:0;">
          <span class="unit" id="comp-bub-stardepth-val">${Math.round((obj.starDepth ?? 0.5) * 100)}</span>
        </div>
        <div class="prop-row">
          <label title="Irrégularité des piquants" style="min-width:44px;text-align:center;">≈</label>
          <input type="range" id="comp-bub-starjitter" min="0" max="50" step="1" value="${Math.round((obj.starJitter ?? 0.3) * 100)}" style="flex:1;min-width:0;">
          <span class="unit" id="comp-bub-starjitter-val">${Math.round((obj.starJitter ?? 0.3) * 100)}</span>
        </div>
        ` : ''}
        <!-- Ligne unique : épaisseur + style de trait côte à côte -->
        <div class="prop-row" style="gap:6px;">
          <label title="Épaisseur du trait" style="min-width:20px;text-align:center;">▬</label>
          <input type="range" id="comp-bub-linewidth" min="1" max="12" step="0.5" value="${obj.lineWidth ?? 2}" style="flex:0 1 80px;min-width:40px;">
          <span class="unit" id="comp-bub-linewidth-val" style="min-width:20px;font-size:11px;">${obj.lineWidth ?? 2}</span>
          <select id="comp-bub-linestyle" style="flex:1;min-width:0;font-size:12px;max-width:110px;">
            <option value="solid"  ${(obj.lineStyle || 'solid') === 'solid'  ? 'selected' : ''}>Simple</option>
            <option value="double" ${obj.lineStyle === 'double' ? 'selected' : ''}>Double</option>
            <option value="dashed" ${obj.lineStyle === 'dashed' ? 'selected' : ''}>Tirets</option>
            <option value="dotted" ${obj.lineStyle === 'dotted' ? 'selected' : ''}>Pointillés</option>
            <option value="brush"  ${obj.lineStyle === 'brush'  ? 'selected' : ''}>Pinceau</option>
          </select>
        </div>
        <!-- Ligne unique : couleur trait + couleur fond côte à côte -->
        <div class="prop-row" style="gap:6px;">
          <label title="Couleur du trait" style="min-width:20px;text-align:center;">●</label>
          <input type="color" id="comp-bub-strokecolor" value="${obj.strokeColor || '#1e1e2e'}" style="flex:0 0 auto;width:32px;padding:2px;height:24px;">
          <label title="Couleur de fond" style="min-width:20px;text-align:center;">○</label>
          <input type="color" id="comp-bub-fillcolor" value="${obj.fillColor || '#ffffff'}" style="flex:0 0 auto;width:32px;padding:2px;height:24px;">
          <label style="font-size:11px;display:flex;align-items:center;gap:4px;">
            <input type="checkbox" id="comp-bub-filltransparent" ${obj.fillTransparent ? 'checked' : ''}> trans.
          </label>
        </div>
                ${obj.shape === 'thought' ? `
        <div class="prop-row" style="gap:4px;">
          <label title="Nombre d'ondulations" style="order:0;min-width:20px;">∿</label>
          <input type="range" id="comp-bub-bumps" class="comp-slider-sm" min="4" max="24" step="1" value="${obj.bumps || 10}" style="order:1;flex:1;min-width:0;">
          <span class="unit" id="comp-bub-bumps-val" style="order:2;min-width:22px;">${obj.bumps || 10}</span>
        </div>
        
        <div class="prop-row" style="gap:4px;">
          <label title="Nombre de points de la queue" style="order:0;min-width:20px;">⋯</label>
          <input type="range" id="comp-bub-taildots" class="comp-slider-sm" min="3" max="6" step="1" value="${obj.tailDots || 4}" list="comp-bub-taildots-marks" style="order:1;flex:1;min-width:0;">
          <datalist id="comp-bub-taildots-marks">
            <option value="3"></option>
            <option value="4"></option>
            <option value="5"></option>
            <option value="6"></option>
          </datalist>
          <span class="unit" id="comp-bub-taildots-val" style="order:2;min-width:22px;">${obj.tailDots || 4}</span>
        </div>

        <div class="prop-row" style="gap:4px;">
          <label title="Grosseur des points de la queue" style="order:0;min-width:20px;">◎</label>
          <input type="range" id="comp-bub-tailsize" class="comp-slider-sm" min="50" max="250" step="5" value="${Math.round((obj.tailDotScale ?? 1) * 100)}" style="order:1;flex:1;min-width:0;">
          <span class="unit" id="comp-bub-tailsize-val" style="order:2;min-width:22px;">${Math.round((obj.tailDotScale ?? 1) * 100)}</span>
        </div>
        <div class="prop-row" style="gap:4px;">
          <label title="Profondeur des bosses" style="order:0;min-width:20px;">◡</label>
          <input type="range" id="comp-bub-bumpdepth" class="comp-slider-sm" min="15" max="60" step="1" value="${Math.round((obj.bumpDepth || 0.3) * 100)}" style="order:1;flex:1;min-width:0;">
          <span class="unit" id="comp-bub-bumpdepth-val" style="order:2;min-width:22px;">${Math.round((obj.bumpDepth || 0.3) * 100)}</span>
        </div> 
        ` : ''}
               ${obj.shape !== 'thought' ? `
        <div class="prop-row">
          <button id="comp-bub-sculpt-toggle" style="flex:1;padding:6px;border:1px solid #dcdce0;border-radius:4px;background:${obj.sculpt?.active ? '#3b82f6' : '#f0f0f3'};color:${obj.sculpt?.active ? '#fff' : '#1e1e2e'};cursor:pointer;font-size:12px;">
            ${obj.sculpt?.active ? '✎ Sculpter (actif)' : '✎ Sculpter'}
          </button>
        </div>
        ${obj.sculpt?.points && obj.sculpt.points.length >= 3 ? `
        <div class="prop-row">
          <button id="comp-bub-sculpt-reset" style="flex:1;padding:6px;border:1px solid #dcdce0;border-radius:4px;background:#f0f0f3;cursor:pointer;font-size:12px;">
            ↺ Revenir à la forme d'origine
          </button>
        </div>
        ` : ''}
        ` : ''}
        ${obj.tail ? `
        <div class="prop-row">
          <button id="comp-bub-remove-tail" style="flex:1;padding:6px;border:1px solid #dcdce0;border-radius:4px;background:#f0f0f3;cursor:pointer;font-size:12px;">
            ↺ Retirer la queue
          </button>
        </div>
        ` : ''}
      `;

      // ============================================================
      // PARTIE 2 : "Outils texte" (this.textPropsEl)
      // ============================================================
      this.textPropsEl.innerHTML = `
        <!-- Bouton "Éditer le texte" en haut : fond blanc, bordure noire, icône et texte noirs -->
        <div class="prop-row">
          <button id="comp-bub-edit-text" class="comp-bub-edit-text-btn" title="Éditer le texte de la bulle">
            <img src="assets/crayon.svg" alt="">
            <span>Éditer le texte</span>
          </button>
        </div>
        <!-- Ligne unique : police + couleur texte côte à côte -->
        <div class="prop-row" style="gap:6px;">
          <label title="Police" style="font-size:11px;color:#888;min-width:20px;">Po</label>
          <select id="comp-bub-font" style="flex:1;min-width:0;max-width:110px;font-size:12px;">
            ${buildFontOptionsHTML(obj.textStyle?.fontFamily || 'system-ui')}
          </select>
          <input type="color" id="comp-bub-color" value="${obj.textStyle?.color || '#1e1e2e'}" style="flex:0 0 auto;width:32px;padding:2px;height:24px;" title="Couleur du texte">
        </div>
        <div class="prop-row" style="gap:4px;">
          <label title="Taille" style="order:0;min-width:20px;">Taille</label>
          <input type="range" id="comp-bub-fontsize" class="comp-slider-sm" min="8" max="72" step="1" value="${obj.textStyle?.fontSize || 16}" style="order:1;flex:1;min-width:0;">
          <input type="number" id="comp-bub-fontsize-input" min="8" max="72" step="1" value="${obj.textStyle?.fontSize || 16}" style="order:2;width:48px;padding:2px 4px;font-size:11px;border:1px solid #dcdce0;border-radius:4px;flex:0 0 auto;">
        </div>
        <div class="prop-row" style="gap:8px;">
          <button id="comp-bub-bold" title="Gras" style="flex:1;padding:4px 8px;border:1px solid #dcdce0;border-radius:4px;background:${obj.textStyle?.bold ? '#3b82f6' : '#f0f0f3'};color:${obj.textStyle?.bold ? '#fff' : '#1e1e2e'};cursor:pointer;font-weight:700;">G</button>
          <button id="comp-bub-italic" title="Italique" style="flex:1;padding:4px 8px;border:1px solid #dcdce0;border-radius:4px;background:${obj.textStyle?.italic ? '#3b82f6' : '#f0f0f3'};color:${obj.textStyle?.italic ? '#fff' : '#1e1e2e'};cursor:pointer;font-style:italic;">I</button>
          <button id="comp-bub-underline" title="Souligné" style="flex:1;padding:4px 8px;border:1px solid #dcdce0;border-radius:4px;background:${obj.textStyle?.underline ? '#3b82f6' : '#f0f0f3'};color:${obj.textStyle?.underline ? '#fff' : '#1e1e2e'};cursor:pointer;text-decoration:underline;">S</button>
        </div>
        <div class="prop-row" style="gap:8px;">
          <button id="comp-bub-align-left" title="Gauche" style="flex:1;padding:4px 8px;border:1px solid #dcdce0;border-radius:4px;background:${obj.textStyle?.align === 'left' ? '#3b82f6' : '#f0f0f3'};color:${obj.textStyle?.align === 'left' ? '#fff' : '#1e1e2e'};cursor:pointer;">⇤</button>
          <button id="comp-bub-align-center" title="Centre" style="flex:1;padding:4px 8px;border:1px solid #dcdce0;border-radius:4px;background:${(!obj.textStyle?.align || obj.textStyle?.align === 'center') ? '#3b82f6' : '#f0f0f3'};color:${(!obj.textStyle?.align || obj.textStyle?.align === 'center') ? '#fff' : '#1e1e2e'};cursor:pointer;">≡</button>
          <button id="comp-bub-align-right" title="Droite" style="flex:1;padding:4px 8px;border:1px solid #dcdce0;border-radius:4px;background:${obj.textStyle?.align === 'right' ? '#3b82f6' : '#f0f0f3'};color:${obj.textStyle?.align === 'right' ? '#fff' : '#1e1e2e'};cursor:pointer;">⇥</button>
          <button id="comp-bub-align-justify" title="Justifié" style="flex:1;padding:4px 8px;border:1px solid #dcdce0;border-radius:4px;background:${obj.textStyle?.align === 'justify' ? '#3b82f6' : '#f0f0f3'};color:${obj.textStyle?.align === 'justify' ? '#fff' : '#1e1e2e'};cursor:pointer;">☰</button>
        </div>
        <div class="prop-row" style="gap:4px;">
          <label title="Interlignage (multiplicateur)" style="order:0;min-width:20px;font-size:11px;">Inter.</label>
          <input type="range" id="comp-bub-lineheight" class="comp-slider-sm" min="0.8" max="2.5" step="0.05" value="${obj.textStyle?.lineHeight ?? 1.25}" style="order:1;flex:1;min-width:0;">
          <span class="unit" id="comp-bub-lineheight-val" style="order:2;min-width:30px;font-size:11px;">${(obj.textStyle?.lineHeight ?? 1.25).toFixed(2)}</span>
        </div>
        <div class="prop-row" style="gap:4px;">
          <label title="Espacement des lettres (en px)" style="order:0;min-width:20px;font-size:11px;">Esp.</label>
          <input type="range" id="comp-bub-letterspacing" class="comp-slider-sm" min="-2" max="10" step="0.5" value="${obj.textStyle?.letterSpacing ?? 0}" style="order:1;flex:1;min-width:0;">
          <span class="unit" id="comp-bub-letterspacing-val" style="order:2;min-width:30px;font-size:11px;">${obj.textStyle?.letterSpacing ?? 0}</span>
        </div>
      `;

      const ensureTextStyle = () => {
        if (!obj.textStyle) {
          obj.textStyle = {
            fontFamily: 'system-ui',
            fontSize: 16,
            color: '#1e1e2e',
            bold: false,
            italic: false,
            underline: false,
            align: 'center'
          };
        }
      };

      const applyTextStyleToDOM = () => {
        const gEl = this.svgEl.querySelector(`.comp-obj-g[data-object-id="${obj.id}"]`);
        if (!gEl) return;
        const textDiv = gEl.querySelector('foreignObject > div');
        if (!textDiv) return;
        const ts = obj.textStyle;
        textDiv.style.fontFamily = `${ts.fontFamily}, sans-serif`;
        textDiv.style.fontSize = ts.fontSize + 'px';
        textDiv.style.color = ts.color;
        textDiv.style.fontWeight = ts.bold ? '700' : '400';
        textDiv.style.fontStyle = ts.italic ? 'italic' : 'normal';
        textDiv.style.textDecoration = ts.underline ? 'underline' : 'none';
        textDiv.style.textAlign = ts.align;
        textDiv.style.justifyContent =
          ts.align === 'left' ? 'flex-start' :
          ts.align === 'right' ? 'flex-end' : 'center';
        textDiv.style.lineHeight = (ts.lineHeight ?? 1.25);
        textDiv.style.letterSpacing = (ts.letterSpacing ?? 0) + 'px';
      };

      // ---- Handlers RÉGLAGES DES BULLES (this.propsEl) ----
      const sculptBtn = this.propsEl.querySelector('#comp-bub-sculpt-toggle');
      if (sculptBtn) {
        sculptBtn.addEventListener('click', () => {
          const objId = obj.id;
          this.store.update(() => {
            const found = this._findObject(objId);
            if (!found) return;
            const o = found.obj;
            if (!o.sculpt) o.sculpt = { active: false, points: null };
            o.sculpt.active = !o.sculpt.active;
            if (o.sculpt.active && !o.sculpt.points) {
              o.sculpt.points = this._initBubbleSculptPoints(o);
            }
            const cc = this.store.getCase(this.currentCaseId);
            if (cc) cc.modified = true;
          });
          this.render(this.store.getState());
        });
      }

      const resetSculptBtn = this.propsEl.querySelector('#comp-bub-sculpt-reset');
      if (resetSculptBtn) {
        resetSculptBtn.addEventListener('click', () => {
          this.store.update(() => {
            obj.sculpt = { active: false, points: null };
            c.modified = true;
          });
          this.render(this.store.getState());
        });
      }
      const freeSmoothInput = this.propsEl.querySelector('#comp-bub-freesmooth');
      if (freeSmoothInput) {
        freeSmoothInput.addEventListener('input', (e) => {
          obj.freeSmoothness = +e.target.value;
          const lbl = this.propsEl.querySelector('#comp-bub-freesmooth-val');
          if (lbl) lbl.textContent = e.target.value;
          this.render(this.store.getState());
        });
        freeSmoothInput.addEventListener('change', () => {
          this.store.update(() => { c.modified = true; });
        });
      }
      const radiusInput = this.propsEl.querySelector('#comp-bub-radius');
      if (radiusInput) {
        radiusInput.addEventListener('input', (e) => {
          obj.radius = +e.target.value;
          const lbl = this.propsEl.querySelector('#comp-bub-radius-val');
          if (lbl) lbl.textContent = e.target.value;
          this._quickUpdateBubble(obj);
        });
        radiusInput.addEventListener('change', () => {
          this.store.update(() => { c.modified = true; });
        });
      }
      const starCountInput = this.propsEl.querySelector('#comp-bub-starcount');
      if (starCountInput) {
        starCountInput.addEventListener('input', (e) => {
          obj.starCount = +e.target.value;
          const lbl = this.propsEl.querySelector('#comp-bub-starcount-val');
          if (lbl) lbl.textContent = e.target.value;
          this.render(this.store.getState());
        });
        starCountInput.addEventListener('change', () => {
          this.store.update(() => { c.modified = true; });
        });
      }
      const starDepthInput = this.propsEl.querySelector('#comp-bub-stardepth');
      if (starDepthInput) {
        starDepthInput.addEventListener('input', (e) => {
          obj.starDepth = +e.target.value / 100;
          const lbl = this.propsEl.querySelector('#comp-bub-stardepth-val');
          if (lbl) lbl.textContent = e.target.value;
          this.render(this.store.getState());
        });
        starDepthInput.addEventListener('change', () => {
          this.store.update(() => { c.modified = true; });
        });
      }
      const starJitterInput = this.propsEl.querySelector('#comp-bub-starjitter');
      if (starJitterInput) {
        starJitterInput.addEventListener('input', (e) => {
          obj.starJitter = +e.target.value / 100;
          const lbl = this.propsEl.querySelector('#comp-bub-starjitter-val');
          if (lbl) lbl.textContent = e.target.value;
          this.render(this.store.getState());
        });
        starJitterInput.addEventListener('change', () => {
          this.store.update(() => { c.modified = true; });
        });
      }
      const bumpsInput = this.propsEl.querySelector('#comp-bub-bumps');
      if (bumpsInput) {
        bumpsInput.addEventListener('input', (e) => {
          obj.bumps = +e.target.value;
          const lbl = this.propsEl.querySelector('#comp-bub-bumps-val');
          if (lbl) lbl.textContent = e.target.value;
          this._quickUpdateBubble(obj);
        });
        bumpsInput.addEventListener('change', () => {
          this.store.update(() => { c.modified = true; });
        });
      }
      const tailDotsInput = this.propsEl.querySelector('#comp-bub-taildots');
      if (tailDotsInput) {
        tailDotsInput.addEventListener('input', (e) => {
          obj.tailDots = +e.target.value;
          const lbl = this.propsEl.querySelector('#comp-bub-taildots-val');
          if (lbl) lbl.textContent = e.target.value;
          this.render(this.store.getState());
        });
        tailDotsInput.addEventListener('change', () => {
          this.store.update(() => { c.modified = true; });
        });
      }
      const lineWidthInput = this.propsEl.querySelector('#comp-bub-linewidth');
      if (lineWidthInput) {
        lineWidthInput.addEventListener('input', (e) => {
          obj.lineWidth = +e.target.value;
          const lbl = this.propsEl.querySelector('#comp-bub-linewidth-val');
          if (lbl) lbl.textContent = e.target.value;
          const allGs = this.svgEl.querySelectorAll(`.comp-obj-g[data-object-id="${obj.id}"]`);
          for (const gEl of allGs) {
            gEl.querySelectorAll('[stroke="#1e1e2e"]').forEach(el => {
              el.setAttribute('stroke-width', obj.lineWidth);
            });
          }
        });
        lineWidthInput.addEventListener('change', () => {
          this.store.update(() => { c.modified = true; });
        });
      }
      const tailSizeInput = this.propsEl.querySelector('#comp-bub-tailsize');
      if (tailSizeInput) {
        tailSizeInput.addEventListener('input', (e) => {
          obj.tailDotScale = +e.target.value / 100;
          const lbl = this.propsEl.querySelector('#comp-bub-tailsize-val');
          if (lbl) lbl.textContent = e.target.value;
          this._quickUpdateBubble(obj);
        });
        tailSizeInput.addEventListener('change', () => {
          this.store.update(() => { c.modified = true; });
        });
      }
      const bumpDepthInput = this.propsEl.querySelector('#comp-bub-bumpdepth');
      if (bumpDepthInput) {
        bumpDepthInput.addEventListener('input', (e) => {
          obj.bumpDepth = +e.target.value / 100;
          const lbl = this.propsEl.querySelector('#comp-bub-bumpdepth-val');
          if (lbl) lbl.textContent = e.target.value;
          this._quickUpdateBubble(obj);
        });
        bumpDepthInput.addEventListener('change', () => {
          this.store.update(() => { c.modified = true; });
        });
      }
      const lineStyleInput = this.propsEl.querySelector('#comp-bub-linestyle');
      if (lineStyleInput) {
        lineStyleInput.addEventListener('change', (e) => {
          obj.lineStyle = e.target.value;
          this.store.update(() => { c.modified = true; });
          this.render(this.store.getState());
        });
      }
      const strokeColorInput = this.propsEl.querySelector('#comp-bub-strokecolor');
      if (strokeColorInput) {
        strokeColorInput.addEventListener('input', (e) => {
          obj.strokeColor = e.target.value;
          this.render(this.store.getState());
        });
        strokeColorInput.addEventListener('change', () => {
          this.store.update(() => { c.modified = true; });
        });
      }
      const fillColorInput = this.propsEl.querySelector('#comp-bub-fillcolor');
      if (fillColorInput) {
        fillColorInput.addEventListener('input', (e) => {
          obj.fillColor = e.target.value;
          obj.fillTransparent = false;
          const chk = this.propsEl.querySelector('#comp-bub-filltransparent');
          if (chk) chk.checked = false;
          this.render(this.store.getState());
        });
        fillColorInput.addEventListener('change', () => {
          this.store.update(() => { c.modified = true; });
        });
      }
      const fillTransparentInput = this.propsEl.querySelector('#comp-bub-filltransparent');
      if (fillTransparentInput) {
        fillTransparentInput.addEventListener('change', (e) => {
          obj.fillTransparent = e.target.checked;
          this.store.update(() => { c.modified = true; });
          this.render(this.store.getState());
        });
      }
      // (Bouton "Supprimer" retiré : la suppression passe par le tiroir Actions)

      // ---- Handlers OUTILS TEXTE (this.textPropsEl) ----
      const editTextBtn = this.textPropsEl.querySelector('#comp-bub-edit-text');
      if (editTextBtn) {
        editTextBtn.addEventListener('click', () => {
          this.startBubbleTextEdit(obj.id);
        });
      }
      const fontSelect = this.textPropsEl.querySelector('#comp-bub-font');
      if (fontSelect) {
        fontSelect.addEventListener('change', (e) => {
          ensureTextStyle();
          obj.textStyle.fontFamily = e.target.value;
          applyTextStyleToDOM();
          this.store.update(() => { c.modified = true; });
          this.render(this.store.getState());
        });
      }
      const fontSizeSlider = this.textPropsEl.querySelector('#comp-bub-fontsize');
      const fontSizeInput = this.textPropsEl.querySelector('#comp-bub-fontsize-input');
      const syncFontSize = (value) => {
        const v = Math.max(8, Math.min(72, Math.round(value)));
        ensureTextStyle();
        obj.textStyle.fontSize = v;
        if (fontSizeSlider) fontSizeSlider.value = v;
        if (fontSizeInput) fontSizeInput.value = v;
        applyTextStyleToDOM();
      };
      if (fontSizeSlider) {
        fontSizeSlider.addEventListener('input', (e) => {
          syncFontSize(+e.target.value);
        });
        fontSizeSlider.addEventListener('change', () => {
          this.store.update(() => { c.modified = true; });
        });
      }
      if (fontSizeInput) {
        fontSizeInput.addEventListener('change', (e) => {
          const v = +e.target.value;
          if (!isNaN(v)) syncFontSize(v);
          this.store.update(() => { c.modified = true; });
          this.render(this.store.getState());
        });
      }
      const colorInput = this.textPropsEl.querySelector('#comp-bub-color');
      if (colorInput) {
        colorInput.addEventListener('input', (e) => {
          ensureTextStyle();
          obj.textStyle.color = e.target.value;
          applyTextStyleToDOM();
        });
        colorInput.addEventListener('change', () => {
          this.store.update(() => { c.modified = true; });
        });
      }
      const boldBtn = this.textPropsEl.querySelector('#comp-bub-bold');
      if (boldBtn) {
        boldBtn.addEventListener('click', () => {
          ensureTextStyle();
          obj.textStyle.bold = !obj.textStyle.bold;
          applyTextStyleToDOM();
          this.store.update(() => { c.modified = true; });
          this.render(this.store.getState());
        });
      }
      const italicBtn = this.textPropsEl.querySelector('#comp-bub-italic');
      if (italicBtn) {
        italicBtn.addEventListener('click', () => {
          ensureTextStyle();
          obj.textStyle.italic = !obj.textStyle.italic;
          applyTextStyleToDOM();
          this.store.update(() => { c.modified = true; });
          this.render(this.store.getState());
        });
      }
      const underlineBtn = this.textPropsEl.querySelector('#comp-bub-underline');
      if (underlineBtn) {
        underlineBtn.addEventListener('click', () => {
          ensureTextStyle();
          obj.textStyle.underline = !obj.textStyle.underline;
          applyTextStyleToDOM();
          this.store.update(() => { c.modified = true; });
          this.render(this.store.getState());
        });
      }
      const setAlign = (align) => {
        ensureTextStyle();
        obj.textStyle.align = align;
        applyTextStyleToDOM();
        this.store.update(() => { c.modified = true; });
        this.render(this.store.getState());
      };
      ['left', 'center', 'right', 'justify'].forEach((a) => {
        const btn = this.textPropsEl.querySelector(`#comp-bub-align-${a}`);
        if (btn) btn.addEventListener('click', () => setAlign(a));
      });

      // --- Interlignage ---
      const lhInput = this.textPropsEl.querySelector('#comp-bub-lineheight');
      if (lhInput) {
        lhInput.addEventListener('input', (e) => {
          ensureTextStyle();
          const v = parseFloat(e.target.value);
          obj.textStyle.lineHeight = v;
          const lbl = this.textPropsEl.querySelector('#comp-bub-lineheight-val');
          if (lbl) lbl.textContent = v.toFixed(2);
          applyTextStyleToDOM();
        });
        lhInput.addEventListener('change', () => {
          this.store.update(() => { c.modified = true; });
        });
      }

      // --- Espacement des lettres ---
      const lsInput = this.textPropsEl.querySelector('#comp-bub-letterspacing');
      if (lsInput) {
        lsInput.addEventListener('input', (e) => {
          ensureTextStyle();
          const v = parseFloat(e.target.value);
          obj.textStyle.letterSpacing = v;
          const lbl = this.textPropsEl.querySelector('#comp-bub-letterspacing-val');
          if (lbl) lbl.textContent = v;
          applyTextStyleToDOM();
        });
        lsInput.addEventListener('change', () => {
          this.store.update(() => { c.modified = true; });
        });
      }

      return;
    }
    
     // ============================================================
    // ÉMANATA
    // ============================================================
    if (obj.type === 'emanata') {
      const def = EMANATAS.find(e => e.id === obj.emanataId);
      const emanataName = def ? def.name : obj.emanataId;

      this.propsEl.innerHTML = `
        <p style="font-size:12px;color:#4a4a55;margin-bottom:8px;">Émanata : <strong>${emanataName}</strong></p>
        <div class="prop-row" style="gap:6px;">
          <label style="flex:1;min-width:0;white-space:nowrap;font-size:11px;color:#4a4a55;">Place dans le calque</label>
          <button id="comp-obj-up" title="Monter" style="width:32px;padding:4px 0;flex:0 0 auto;">▲</button>
          <button id="comp-obj-down" title="Descendre" style="width:32px;padding:4px 0;flex:0 0 auto;">▼</button>
        </div>
        <div class="prop-row" style="gap:4px;">
          <label title="Rotation" style="order:0;min-width:20px;">↻</label>
          <input type="range" id="comp-obj-rotation" class="comp-slider-sm" min="0" max="360" step="1" value="${obj.rotation || 0}" style="order:1;flex:1;min-width:0;">
          <span class="unit" id="comp-obj-rotation-val" style="order:2;">${obj.rotation || 0}°</span>
          <button class="comp-reset comp-reset-sm" data-reset="rotation" title="Réinitialiser la rotation" style="order:3;">↺</button>
        </div>
        <div class="prop-row" style="gap:4px;">
          <label title="Opacité" style="order:0;min-width:20px;">◐</label>
          <input type="range" id="comp-shape-opacity" class="comp-slider-sm" min="0" max="100" step="1" value="${Math.round((obj.opacity ?? 1) * 100)}" style="order:1;flex:1;min-width:0;">
          <span class="unit" id="comp-shape-opacity-val" style="order:2;">${Math.round((obj.opacity ?? 1) * 100)}</span>
          <button class="comp-reset comp-reset-sm" data-reset="op" title="Réinitialiser l'opacité" style="order:3;">↺</button>
        </div>
        <div class="prop-row">
          <label title="Couleur du trait" style="flex:0 0 auto;">●</label>
          <input type="color" id="comp-emanata-stroke" value="${obj.strokeColor || '#414547'}" style="flex:1;min-width:0;padding:2px;height:26px;">
        </div>
        <div class="prop-row">
          <label title="Couleur de fond" style="flex:0 0 auto;">○</label>
          <input type="color" id="comp-emanata-fill" value="${obj.fillColor || '#87d6cd'}" style="flex:1;min-width:0;padding:2px;height:26px;" ${obj.fillTransparent ? 'disabled' : ''}>
          <label style="font-size:11px;display:flex;align-items:center;gap:4px;flex-shrink:0;">
            <input type="checkbox" id="comp-emanata-filltransparent" ${obj.fillTransparent ? 'checked' : ''}> trans.
          </label>
        </div>
        <div class="prop-row">
          <label title="Épaisseur du trait">▬</label>
          <input type="number" id="comp-emanata-width" min="1" max="50" value="${obj.lineWidth || 2}" style="width:48px;padding:3px 6px;font-size:12px;border:1px solid #dcdce0;border-radius:4px;">
        </div>
        <div class="prop-row"><button id="comp-del" style="flex:1;padding:6px;border:1px solid #dcdce0;border-radius:4px;background:#f0f0f3;cursor:pointer;font-size:12px;">🗑 Supprimer</button></div>
      `;

      // Rotation : slider + input number synchronisés.
      // _quickUpdateDuringDrag est la méthode éprouvée pour les strokes
      // (elle met à jour le path, la bbox hitbox et la rotation sur les
      // deux calques — overflow + principal).
      const rotSlider = this.propsEl.querySelector('#comp-obj-rotation');
      const rotNumber = this.propsEl.querySelector('#comp-obj-rotation-input');

      const applyRotation = (value, syncNumberField) => {
        let v = +value;
        if (isNaN(v)) return;
        v = ((v % 360) + 360) % 360;
        obj.rotation = v;
        if (rotSlider) rotSlider.value = v;
        if (syncNumberField && rotNumber) rotNumber.value = Math.round(v);
        this._quickUpdateDuringDrag(obj);
        this.store.update(() => { c.modified = true; }, { silent: true });
      };

      if (rotSlider) {
        rotSlider.addEventListener('input', (e) => applyRotation(e.target.value, true));
        rotSlider.addEventListener('change', () => {
          this.store.update(() => { c.modified = true; });
        });
      }
      if (rotNumber) {
        rotNumber.addEventListener('input', (e) => applyRotation(e.target.value, false));
        rotNumber.addEventListener('change', () => {
          const v = ((obj.rotation % 360) + 360) % 360;
          obj.rotation = v;
          rotNumber.value = Math.round(v);
          if (rotSlider) rotSlider.value = v;
          this.store.update(() => { c.modified = true; });
          this.render(this.store.getState());
        });
      }

      const opacInput = this.propsEl.querySelector('#comp-shape-opacity');
      opacInput.addEventListener('input', (e) => {
        obj.opacity = +e.target.value / 100;
        this.propsEl.querySelector('#comp-shape-opacity-val').textContent = e.target.value;
        const allGs = this.svgEl.querySelectorAll(`.comp-obj-g[data-object-id="${obj.id}"]`);
        for (const g of allGs) {
          g.setAttribute('opacity', obj.opacity);
        }
      });
      opacInput.addEventListener('change', () => {
        this.store.update(() => { c.modified = true; });
      });

      const strokeInput = this.propsEl.querySelector('#comp-emanata-stroke');
      strokeInput.addEventListener('input', (e) => {
        obj.strokeColor = e.target.value;
        this.store.update(() => { c.modified = true; });
        this.render(this.store.getState());
      });

      const fillInput = this.propsEl.querySelector('#comp-emanata-fill');
      fillInput.addEventListener('input', (e) => {
        obj.fillColor = e.target.value;
        this.store.update(() => { c.modified = true; });
        this.render(this.store.getState());
      });
      
            const fillTransparentInput = this.propsEl.querySelector('#comp-emanata-filltransparent');
      if (fillTransparentInput) {
        fillTransparentInput.addEventListener('change', (e) => {
          obj.fillTransparent = e.target.checked;
          this.store.update(() => { c.modified = true; });
          this.render(this.store.getState());
        });
      }

      const widthInput = this.propsEl.querySelector('#comp-emanata-width');
      widthInput.addEventListener('change', (e) => {
        obj.lineWidth = Math.max(1, +e.target.value || 1);
        this.store.update(() => { c.modified = true; });
        this.render(this.store.getState());
      });

      this.propsEl.querySelector('#comp-obj-up').addEventListener('click', () => this.moveObject(obj.id, +1));
      this.propsEl.querySelector('#comp-obj-down').addEventListener('click', () => this.moveObject(obj.id, -1));
      this.propsEl.querySelector('#comp-del').addEventListener('click', () => this.deleteSelectedObject());
      this.propsEl.querySelectorAll('.comp-reset').forEach(btn => {
        btn.addEventListener('click', () => {
          const key = btn.dataset.reset;
          if (key === 'rotation') obj.rotation = 0;
          if (key === 'op') obj.opacity = 1;
          this.store.update(() => { c.modified = true; });
          this.render(this.store.getState());
        });
      });

      return;
    } 
    
    // ============================================================
    // TEXTE LIBRE (type 'text')
    // ============================================================
    if (obj.type === 'text') {
      this.propsEl.innerHTML = `
        <p style="font-size:12px;color:#4a4a55;margin-bottom:8px;">Texte libre</p>
        <div class="prop-row">
          <button id="comp-text-edit" style="flex:1;padding:6px;border:1px solid #dcdce0;border-radius:4px;background:#3b82f6;color:#fff;cursor:pointer;font-size:12px;">
            ✏️ Éditer le texte
          </button>
        </div>
        <div class="prop-row" style="gap:4px;">
          <label title="Opacité" style="order:0;min-width:20px;">◐</label>
          <input type="range" id="comp-text-opacity" class="comp-slider-sm" min="0" max="100" step="1" value="${Math.round((obj.opacity ?? 1) * 100)}" style="order:1;flex:1;min-width:0;">
          <span class="unit" id="comp-text-opacity-val" style="order:2;">${Math.round((obj.opacity ?? 1) * 100)}</span>
        </div>
        <div class="prop-row" style="gap:4px;">
          <label title="Rotation" style="order:0;min-width:20px;">↻</label>
          <input type="range" id="comp-text-rotation" class="comp-slider-sm" min="0" max="360" step="1" value="${obj.rotation || 0}" style="order:1;flex:1;min-width:0;">
          <span class="unit" id="comp-text-rotation-val" style="order:2;">${obj.rotation || 0}°</span>
        </div>
        <div class="prop-row" style="gap:4px;">
          <label title="Interlignage (multiplicateur)" style="order:0;min-width:20px;font-size:11px;">Inter.</label>
          <input type="range" id="comp-text-lineheight" class="comp-slider-sm" min="0.8" max="2.5" step="0.05" value="${obj.textStyle?.lineHeight ?? 1.25}" style="order:1;flex:1;min-width:0;">
          <span class="unit" id="comp-text-lineheight-val" style="order:2;min-width:30px;font-size:11px;">${(obj.textStyle?.lineHeight ?? 1.25).toFixed(2)}</span>
        </div>
        <div class="prop-row" style="gap:4px;">
          <label title="Espacement des lettres (en px)" style="order:0;min-width:20px;font-size:11px;">Esp.</label>
          <input type="range" id="comp-text-letterspacing" class="comp-slider-sm" min="-2" max="10" step="0.5" value="${obj.textStyle?.letterSpacing ?? 0}" style="order:1;flex:1;min-width:0;">
          <span class="unit" id="comp-text-letterspacing-val" style="order:2;min-width:30px;font-size:11px;">${obj.textStyle?.letterSpacing ?? 0}</span>
        </div>
        <div class="prop-row">
          <label title="Ordre dans le calque">≡</label>
          <button id="comp-text-up" title="Monter" style="flex:1;">▲</button>
          <button id="comp-text-down" title="Descendre" style="flex:1;">▼</button>
        </div>
        <div class="prop-row">
          <button id="comp-del" style="flex:1;padding:6px;border:1px solid #dcdce0;border-radius:4px;background:#f0f0f3;cursor:pointer;font-size:12px;">🗑 Supprimer</button>
        </div>
      `;

      const editBtn = this.propsEl.querySelector('#comp-text-edit');
      if (editBtn) {
        editBtn.addEventListener('click', () => {
          this.startTextEdit(obj.id);
        });
      }

           const opInput = this.propsEl.querySelector('#comp-text-opacity');
      if (opInput) {
        opInput.addEventListener('input', (e) => {
          obj.opacity = +e.target.value / 100;
          const lbl = this.propsEl.querySelector('#comp-text-opacity-val');
          if (lbl) lbl.textContent = e.target.value;
          const allGs = this.svgEl.querySelectorAll(`.comp-obj-g[data-object-id="${obj.id}"]`);
          for (const g of allGs) {
            g.setAttribute('opacity', obj.opacity);
          }
        });
        opInput.addEventListener('change', () => {
          this.store.update(() => { c.modified = true; });
        });
      }

      const rotInput = this.propsEl.querySelector('#comp-text-rotation');
      if (rotInput) {
        rotInput.addEventListener('input', (e) => {
          obj.rotation = +e.target.value;
          const lbl = this.propsEl.querySelector('#comp-text-rotation-val');
          if (lbl) lbl.textContent = e.target.value + '°';
          const allGs = this.svgEl.querySelectorAll(`.comp-obj-g[data-object-id="${obj.id}"]`);
          for (const gEl of allGs) {
            gEl.setAttribute('transform',
              `translate(${obj.x} ${obj.y}) translate(${obj.w / 2} ${obj.h / 2}) rotate(${obj.rotation}) translate(${-obj.w / 2} ${-obj.h / 2})`);
          }
        });
        rotInput.addEventListener('change', () => {
          this.store.update(() => { c.modified = true; });
        });
      }

      // --- Interlignage (texte libre) ---
      // Pendant le drag : on modifie directement le style du <div>
      // du <foreignObject>, sans reconstruire le DOM (rapide, fluide).
      const lhInput = this.propsEl.querySelector('#comp-text-lineheight');
      if (lhInput) {
        lhInput.addEventListener('input', (e) => {
          if (!obj.textStyle) obj.textStyle = {};
          const v = parseFloat(e.target.value);
          obj.textStyle.lineHeight = v;
          const lbl = this.propsEl.querySelector('#comp-text-lineheight-val');
          if (lbl) lbl.textContent = v.toFixed(2);
          const allGs = this.svgEl.querySelectorAll(`.comp-obj-g[data-object-id="${obj.id}"]`);
          for (const gEl of allGs) {
            const divEl = gEl.querySelector('foreignObject > div');
            if (divEl) divEl.style.lineHeight = v;
          }
        });
        lhInput.addEventListener('change', () => {
          this.store.update(() => { c.modified = true; });
          // Un re-render est utile ici pour que le cadre de sélection
          // suive la nouvelle bbox (la hauteur peut changer).
          this.render(this.store.getState());
        });
      }

      // --- Espacement des lettres (texte libre) ---
      const lsInput = this.propsEl.querySelector('#comp-text-letterspacing');
      if (lsInput) {
        lsInput.addEventListener('input', (e) => {
          if (!obj.textStyle) obj.textStyle = {};
          const v = parseFloat(e.target.value);
          obj.textStyle.letterSpacing = v;
          const lbl = this.propsEl.querySelector('#comp-text-letterspacing-val');
          if (lbl) lbl.textContent = v;
          const allGs = this.svgEl.querySelectorAll(`.comp-obj-g[data-object-id="${obj.id}"]`);
          for (const gEl of allGs) {
            const divEl = gEl.querySelector('foreignObject > div');
            if (divEl) divEl.style.letterSpacing = v + 'px';
          }
        });
        lsInput.addEventListener('change', () => {
          this.store.update(() => { c.modified = true; });
          this.render(this.store.getState());
        });
      }

      const upBtn = this.propsEl.querySelector('#comp-text-up');
      if (upBtn) upBtn.addEventListener('click', () => this.moveObject(obj.id, +1));
      const downBtn = this.propsEl.querySelector('#comp-text-down');
      if (downBtn) downBtn.addEventListener('click', () => this.moveObject(obj.id, -1));

      this.propsEl.querySelector('#comp-del').addEventListener('click', () => {
        this.deleteSelectedObject();
      });

      return;
    }

    // ============================================================
    // TRACÉ (stroke)
    // ============================================================
    if (obj.type === 'stroke') {
      const smooth = obj.smoothness || 0;
      const isClosed = !!obj.closed;
      const hasFill = obj.fill && obj.fill !== 'none';
      this.propsEl.innerHTML = `
        <p style="font-size:12px;color:#4a4a55;margin-bottom:8px;">Tracé (${obj.points.length} points)${isClosed ? ' — fermé' : ''}</p>
        <!-- Bouton Ouvrir / Fermer la forme (inchangé) -->
        <div class="prop-row">
          <button id="comp-stroke-toggle-closed" style="flex:1;padding:6px;border:1px solid #dcdce0;border-radius:4px;background:${isClosed ? '#f0f0f3' : '#3b82f6'};color:${isClosed ? '#1e1e2e' : '#fff'};cursor:pointer;font-size:12px;">
            ${isClosed ? '⬤ Ouvrir la forme' : '⬤ Fermer la forme'}
          </button>
        </div>
        <!-- Rangée couleurs unifiée : trait + remplissage (si fermé) + transparence.
             Les order inline évitent que comp.css ne réordonne les éléments. -->
        <div class="prop-row" style="gap:4px;">
          <label title="Couleur de trait" style="order:0;flex:0 0 auto;min-width:0;font-size:13px;margin:0;">●</label>
          <input type="color" id="comp-stroke-color" value="${obj.color}" style="flex:0 0 auto;width:32px;padding:2px;height:24px;">
          ${ isClosed ? `
          <label title="Couleur de remplissage" style="order:0;flex:0 0 auto;min-width:0;font-size:13px;margin:0 0 0 4px;">○</label>
          <input type="color" id="comp-stroke-fill" value="${hasFill ? obj.fill : '#ffffff'}" style="flex:0 0 auto;width:32px;padding:2px;height:24px;">
          <label style="order:0;flex:0 0 auto;min-width:0;font-size:11px;display:flex;align-items:center;gap:4px;margin:0 0 0 8px;white-space:nowrap;">
            <input type="checkbox" id="comp-stroke-transparent" ${hasFill ? '' : 'checked'}> transparence
          </label>
          ` : '' }
        </div>
        <!-- Rangée unifiée : rotation + flip (comme pour les shapes). -->
        <div class="prop-row" style="gap:4px;">
          <label title="Rotation" style="order:0;min-width:0;">↻</label>
          <input type="range" id="comp-obj-rotation" class="comp-slider-sm" min="0" max="360" step="1" value="${Math.round(obj.rotation || 0)}" style="order:1;flex:1 1 40px;min-width:30px;max-width:100px;">
          <input type="number" id="comp-obj-rotation-input" min="0" max="360" step="1" value="${Math.round(obj.rotation || 0)}" style="order:2;width:42px;padding:2px 4px;font-size:11px;border:1px solid #dcdce0;border-radius:4px;text-align:center;flex:0 0 auto;">
          <span style="order:3;font-size:10px;color:#888;flex:0 0 auto;">°</span>
          <button class="comp-reset comp-reset-sm" data-reset="rotation" title="Réinitialiser la rotation" style="order:4;">↺</button>
          <button id="comp-flip-h" title="Retourner horizontalement" style="order:5;width:20px;height:20px;padding:0;min-width:0;flex:0 0 auto;">↔</button>
          <button id="comp-flip-v" title="Retourner verticalement" style="order:6;width:20px;height:20px;padding:0;min-width:0;flex:0 0 auto;">↕</button>
        </div>
        <!-- Épaisseur + style de trait, sur une seule ligne compacte. -->
        <div class="prop-row" style="gap:6px;">
          <label title="Épaisseur" style="order:0;flex:0 0 auto;min-width:0;">▬</label>
          <input type="number" id="comp-stroke-width" min="1" max="50" value="${obj.width}" style="order:1;width:52px;padding:2px 4px;font-size:11px;border:1px solid #dcdce0;border-radius:4px;flex:0 0 auto;">
          <select id="comp-stroke-style" style="order:2;flex:1;min-width:0;padding:2px 4px;font-size:11px;border:1px solid #dcdce0;border-radius:4px;">
            <option value="solid"  ${(obj.lineStyle || 'solid') === 'solid'  ? 'selected' : ''}>Solide</option>
            <option value="dashed" ${obj.lineStyle === 'dashed' ? 'selected' : ''}>Tirets</option>
            <option value="dotted" ${obj.lineStyle === 'dotted' ? 'selected' : ''}>Pointillés</option>
            <option value="double" ${obj.lineStyle === 'double' ? 'selected' : ''}>Double</option>
            <option value="brush"  ${obj.lineStyle === 'brush'  ? 'selected' : ''}>Pinceau</option>
            <option value="none"   ${obj.lineStyle === 'none'   ? 'selected' : ''}>Aucun</option>
          </select>
        </div>
        <!-- Lissage : slider compact. -->
        <div class="prop-row" style="gap:4px;">
          <label title="Lissage" style="order:0;min-width:0;">〜</label>
          <input type="range" id="comp-stroke-smooth" class="comp-slider-sm" min="0" max="100" step="1" value="${smooth}" style="order:1;flex:1;min-width:0;">
          <span class="unit" style="order:2;min-width:22px;">${smooth}</span>
        </div>
        <!-- Opacité : slider compact + reset compact. -->
        <div class="prop-row" style="gap:4px;">
          <label title="Opacité" style="order:0;min-width:0;">◐</label>
          <input type="range" id="comp-stroke-opacity" class="comp-slider-sm" min="0" max="100" step="1" value="${Math.round((obj.opacity ?? 1) * 100)}" style="order:1;flex:1;min-width:0;">
          <span class="unit" id="comp-stroke-opacity-val" style="order:2;min-width:22px;">${Math.round((obj.opacity ?? 1) * 100)}</span>
          <button class="comp-reset comp-reset-sm" data-reset="op" title="Réinitialiser l'opacité" style="order:3;">↺</button>
        </div>
        <!-- Flou : slider compact + reset compact. -->
        <div class="prop-row" style="gap:4px;">
          <label title="Flou" style="order:0;min-width:0;">≋</label>
          <input type="range" id="comp-stroke-blur" class="comp-slider-sm" min="0" max="100" step="0.5" value="${obj.blur || 0}" style="order:1;flex:1;min-width:0;">
          <span class="unit" id="comp-stroke-blur-val" style="order:2;min-width:22px;">${obj.blur || 0}</span>
          <button class="comp-reset comp-reset-sm" data-reset="blu" title="Réinitialiser le flou" style="order:3;">↺</button>
        </div>
      `;

      // Bouton Fermer / Ouvrir la forme
      const toggleClosedBtn = this.propsEl.querySelector('#comp-stroke-toggle-closed');
      if (toggleClosedBtn) {
        toggleClosedBtn.addEventListener('click', () => {
          this._pushHistory();
          this.store.update(() => {
            obj.closed = !obj.closed;
            // En fermant : applique une couleur de remplissage par défaut
            if (obj.closed && (!obj.fill || obj.fill === 'none')) {
              obj.fill = '#ffffff';
            }
            // En ouvrant : retire le remplissage (sinon une forme ouverte
            // avec fill blanc aurait un rendu bizarre)
            if (!obj.closed) {
              obj.fill = 'none';
            }
            c.modified = true;
          });
          this.render(this.store.getState());
        });
      }

      const strokeFillInput = this.propsEl.querySelector('#comp-stroke-fill');
      const strokeTransparentInput = this.propsEl.querySelector('#comp-stroke-transparent');
      if (strokeFillInput) {
        strokeFillInput.addEventListener('input', (e) => {
          obj.fill = e.target.value;
          if (strokeTransparentInput) strokeTransparentInput.checked = false;
          this.store.update(() => { c.modified = true; });
          this.render(this.store.getState());
        });
      }
      if (strokeTransparentInput) {
        strokeTransparentInput.addEventListener('change', (e) => {
          obj.fill = e.target.checked ? 'none' : (strokeFillInput ? strokeFillInput.value : '#ffffff');
          this.store.update(() => { c.modified = true; });
          this.render(this.store.getState());
        });
      }

      this.propsEl.querySelector('#comp-stroke-color').addEventListener('input', (e) => {
        obj.color = e.target.value;
        this.store.update(() => { c.modified = true; });
        this.render(this.store.getState());
      });
      this.propsEl.querySelector('#comp-stroke-width').addEventListener('change', (e) => {
        obj.width = Math.max(1, +e.target.value || 1);
        this.store.update(() => { c.modified = true; });
        this.render(this.store.getState());
      });

      // Style de trait (solide, tirets, pointillés, double, pinceau, aucun).
      // Re-render complet nécessaire : le path SVG doit être reconstruit
      // avec les bons stroke-dasharray / stroke-width.
      const strokeStyleSelect = this.propsEl.querySelector('#comp-stroke-style');
      if (strokeStyleSelect) {
        strokeStyleSelect.addEventListener('change', (e) => {
          obj.lineStyle = e.target.value;
          this.store.update(() => { c.modified = true; });
          this.render(this.store.getState());
        });
      }
        const smoothInput = this.propsEl.querySelector('#comp-stroke-smooth');
      smoothInput.addEventListener('input', (e) => {
        obj.smoothness = +e.target.value;
        const lbl = this.propsEl.querySelector('#comp-stroke-smooth-val');
        if (lbl) lbl.textContent = e.target.value;
        const allGs = this.svgEl.querySelectorAll(`.comp-obj-g[data-object-id="${obj.id}"]`);
        for (const g of allGs) {
          g.querySelectorAll('path').forEach(p => {
            const stroke = p.getAttribute('stroke');
            if (stroke && stroke !== 'transparent') {
              p.setAttribute('d', this._strokeToPathD(obj.points, obj.smoothness));
            }
          });
        }
      });
      smoothInput.addEventListener('change', () => {
        this.store.update(() => { c.modified = true; });
      });

      const opacInput = this.propsEl.querySelector('#comp-stroke-opacity');
      if (opacInput) {
        opacInput.addEventListener('input', (e) => {
          obj.opacity = +e.target.value / 100;
          const valEl = this.propsEl.querySelector('#comp-stroke-opacity-val');
          if (valEl) valEl.textContent = e.target.value;
          const allGs = this.svgEl.querySelectorAll(`.comp-obj-g[data-object-id="${obj.id}"]`);
          for (const g of allGs) {
            g.setAttribute('opacity', obj.opacity);
          }
        });
        opacInput.addEventListener('change', () => {
          this.store.update(() => { c.modified = true; });
        });
      }

      const blurInput = this.propsEl.querySelector('#comp-stroke-blur');
      if (blurInput) {
        let _strokePendingBlur = null;
        let _strokeRafId = null;
        const applyStrokeBlurNow = () => {
          _strokeRafId = null;
          if (_strokePendingBlur == null) return;
          const allGs = this.svgEl.querySelectorAll(`.comp-obj-g[data-object-id="${obj.id}"]`);
          for (const g of allGs) {
            g.querySelectorAll('path').forEach(p => {
              const stroke = p.getAttribute('stroke');
              if (stroke && stroke !== 'transparent') {
                if (_strokePendingBlur > 0) this._attachBlurFilter(p, obj);
                else p.removeAttribute('filter');
              }
            });
          }
          _strokePendingBlur = null;
        };
        blurInput.addEventListener('input', (e) => {
          obj.blur = +e.target.value;
          const valEl = this.propsEl.querySelector('#comp-stroke-blur-val');
          if (valEl) valEl.textContent = e.target.value;
          _strokePendingBlur = obj.blur;
          if (_strokeRafId == null) _strokeRafId = requestAnimationFrame(applyStrokeBlurNow);
        });
        blurInput.addEventListener('change', () => {
          this.store.update(() => { c.modified = true; });
        });
      }
      // (Handlers #comp-del / #comp-obj-up / #comp-obj-down retirés :
      //  leurs boutons ont été supprimés du HTML. La suppression passe
      //  par le tiroir Actions.)

      // Rotation : slider + input number synchronisés.
      // On utilise _quickUpdateDuringDrag(obj) pour la mise à jour SVG :
      // c'est la méthode déjà éprouvée par le drag de formes (elle
      // reconstruit correctement le <path>, la hitbox et le cadre).
      const rotSlider = this.propsEl.querySelector('#comp-obj-rotation');
      const rotNumber = this.propsEl.querySelector('#comp-obj-rotation-input');

      const applyRotation = (value, syncNumberField) => {
        let v = +value;
        // Saisie vide ou invalide (ex : l'utilisateur efface pour retaper)
        // → on ne touche à rien. Sinon on remettrait à 0 pendant la frappe.
        if (isNaN(v)) return;
        v = ((v % 360) + 360) % 360;   // normalise dans [0, 360)
        obj.rotation = v;
        if (rotSlider) rotSlider.value = v;
        // On ne synchronise le champ number QUE si la valeur vient
        // du slider (sinon on écrase la frappe en cours).
        if (syncNumberField && rotNumber) rotNumber.value = Math.round(v);
        // Mise à jour visuelle ciblée (couche overflow + principale)
        this._quickUpdateDuringDrag(obj);
        // Marquer le projet comme modifié sans re-render (déjà fait)
        this.store.update(() => { c.modified = true; }, { silent: true });
      };

      if (rotSlider) {
        rotSlider.addEventListener('input', (e) => applyRotation(e.target.value, true));
        rotSlider.addEventListener('change', () => {
          this.store.update(() => { c.modified = true; });
        });
      }

      if (rotNumber) {
        rotNumber.addEventListener('input', (e) => applyRotation(e.target.value, false));
        rotNumber.addEventListener('change', () => {
          // Au blur / Entrée : normalise l'affichage (ex : "400" → "40").
          const v = ((obj.rotation % 360) + 360) % 360;
          obj.rotation = v;
          rotNumber.value = Math.round(v);
          if (rotSlider) rotSlider.value = v;
          this.store.update(() => { c.modified = true; });
          this.render(this.store.getState());
        });
      }

      const flipH = this.propsEl.querySelector('#comp-flip-h');
      const flipV = this.propsEl.querySelector('#comp-flip-v');
      if (flipH) flipH.addEventListener('click', () => this.flipObject(obj.id, 'h'));
      if (flipV) flipV.addEventListener('click', () => this.flipObject(obj.id, 'v'));

      this.propsEl.querySelectorAll('.comp-reset').forEach(btn => {
        btn.addEventListener('click', () => {
          const key = btn.dataset.reset;
          switch (key) {
            case 'rotation': obj.rotation = 0; break;
            case 'op':       obj.opacity = 1; break;
            case 'blu':      obj.blur = 0; break;
          }
          this.store.update(() => { c.modified = true; });
          this.render(this.store.getState());
        });
      });

      return;
    }

    // ============================================================
    // FORME (shape)
    // ============================================================
    if (obj.type === 'shape') {
      const isLine = obj.shape === 'line';
      const isRect = obj.shape === 'rect';
      const radius = obj.radius || 0;
      const fill = obj.fill || 'none';
      const hasFill = fill !== 'none';

      this.propsEl.innerHTML = `
        <p style="font-size:12px;color:#4a4a55;margin-bottom:8px;">
          ${ isLine ? 'Ligne' : (isRect ? 'Rectangle' : 'Ovale') }
        </p>
        <div class="prop-row" style="gap:6px;">
          <button id="comp-sculpt-toggle" style="flex:1;padding:5px 4px;border:1px solid #dcdce0;border-radius:4px;background:${obj.sculpt?.active ? '#3b82f6' : '#f0f0f3'};color:${obj.sculpt?.active ? '#fff' : '#1e1e2e'};cursor:pointer;font-size:10px;white-space:nowrap;min-width:0;">
            ${obj.sculpt?.active ? '✎ Sculpter' : '✎ Sculpter'}
          </button>
          <button id="comp-sculpt-reset" style="flex:1;padding:5px 4px;border:1px solid #dcdce0;border-radius:4px;background:${(obj.sculpt?.points && obj.sculpt.points.length >= 3) ? '#f0f0f3' : '#e8e8ec'};color:${(obj.sculpt?.points && obj.sculpt.points.length >= 3) ? '#1e1e2e' : '#aaa'};cursor:${(obj.sculpt?.points && obj.sculpt.points.length >= 3) ? 'pointer' : 'not-allowed'};font-size:10px;white-space:nowrap;min-width:0;" ${(obj.sculpt?.points && obj.sculpt.points.length >= 3) ? '' : 'disabled'}>
            ↺ Forme d'origine
          </button>
        </div>
            ${obj.shape === 'ellipse' && obj.arc && !(obj.sculpt?.points && obj.sculpt.points.length >= 3) ? `
        <div class="prop-row">
          <button id="comp-arc-close" style="flex:1;padding:6px;border:1px solid #dcdce0;border-radius:4px;background:#f0f0f3;cursor:pointer;font-size:12px;">
            ↺ Refermer l'arc (ovale complet)
          </button>
        </div>
        ${!obj.arc.closeSector ? `
        <div class="prop-row">
          <button id="comp-arc-sector" style="flex:1;padding:6px;border:1px solid #dcdce0;border-radius:4px;background:#f0f0f3;cursor:pointer;font-size:12px;">
            ▽ Fermer en secteur (camembert)
          </button>
        </div>
        ` : `
        <div class="prop-row">
          <button id="comp-arc-unsector" style="flex:1;padding:6px;border:1px solid #dcdce0;border-radius:4px;background:#f0f0f3;cursor:pointer;font-size:12px;">
            △ Rouvrir (repasser en arc simple)
          </button>
        </div>
        `}
        ` : ''}
        <!-- Rangée "Place dans le calque" retirée : l'ordre dans le calque
             est déjà géré par le panneau "Pile de cases" de Planche. -->
        <!-- Rangée unifiée : rotation + flip.
             Les order:0..6 en inline sont OBLIGATOIRES : comp.css force
             order:1 sur les labels, order:5 sur les sliders, order:9 sur
             les .comp-reset, ce qui mélangerait l'ordre visuel. -->
        <div class="prop-row" style="gap:4px;">
          <label title="Rotation" style="order:0;min-width:0;">↻</label>
          <input type="range" id="comp-obj-rotation" class="comp-slider-sm" min="0" max="360" step="1" value="${Math.round(obj.rotation || 0)}" style="order:1;flex:1 1 40px;min-width:30px;max-width:100px;">
          <input type="number" id="comp-obj-rotation-input" min="0" max="360" step="1" value="${Math.round(obj.rotation || 0)}" style="order:2;width:42px;padding:2px 4px;font-size:11px;border:1px solid #dcdce0;border-radius:4px;text-align:center;flex:0 0 auto;">
          <span style="order:3;font-size:10px;color:#888;flex:0 0 auto;">°</span>
          <button class="comp-reset comp-reset-sm" data-reset="rotation" title="Réinitialiser la rotation" style="order:4;">↺</button>
          <button id="comp-flip-h" title="Retourner horizontalement" style="order:5;width:20px;height:20px;padding:0;min-width:0;flex:0 0 auto;">↔</button>
          <button id="comp-flip-v" title="Retourner verticalement" style="order:6;width:20px;height:20px;padding:0;min-width:0;flex:0 0 auto;">↕</button>
        </div>
        <!-- Rangée unifiée : couleur de trait + couleur de fond + transparence.
             Les order:0 sur les labels sont nécessaires : comp.css force
             order:1 sur tout label de .prop-row, ce qui les ferait
             apparaître APRÈS leur sélecteur de couleur au lieu d'avant.
             L'override inline garantit l'ordre DOM visuel. -->
        <div class="prop-row" style="gap:4px;">
          <label title="Couleur de trait" style="order:0;flex:0 0 auto;min-width:0;font-size:13px;margin:0;">●</label>
          <input type="color" id="comp-shape-color" value="${obj.color}" style="flex:0 0 auto;width:32px;padding:2px;height:24px;">
          ${ isLine ? '' : `
          <label title="Couleur de fond" style="order:0;flex:0 0 auto;min-width:0;font-size:13px;margin:0 0 0 4px;">○</label>
          <input type="color" id="comp-shape-fill" value="${hasFill ? fill : '#ffffff'}" style="flex:0 0 auto;width:32px;padding:2px;height:24px;">
          <label style="order:0;flex:0 0 auto;min-width:0;font-size:11px;display:flex;align-items:center;gap:4px;margin:0 0 0 8px;white-space:nowrap;">
            <input type="checkbox" id="comp-shape-transparent" ${hasFill ? '' : 'checked'}> transparence
          </label>
          ` }
        </div>
        <div class="prop-row" style="gap:6px;">
          <label title="Épaisseur" style="flex:0 0 auto;">▬</label>
          <input type="number" id="comp-shape-width" min="1" max="50" value="${obj.width}" style="width:48px;padding:3px 6px;font-size:12px;border:1px solid #dcdce0;border-radius:4px;">
          <select id="comp-shape-style" style="flex:1;min-width:0;padding:3px 6px;font-size:12px;border:1px solid #dcdce0;border-radius:4px;">
            <option value="solid"  ${(obj.lineStyle || 'solid') === 'solid'  ? 'selected' : ''}>Solide</option>
            <option value="dashed" ${obj.lineStyle === 'dashed' ? 'selected' : ''}>Tirets</option>
            <option value="dotted" ${obj.lineStyle === 'dotted' ? 'selected' : ''}>Pointillés</option>
            <option value="double" ${obj.lineStyle === 'double' ? 'selected' : ''}>Double</option>
            <option value="brush"  ${obj.lineStyle === 'brush'  ? 'selected' : ''}>Pinceau</option>
            <option value="none"   ${obj.lineStyle === 'none'   ? 'selected' : ''}>Aucun</option>
          </select>
        </div>
        ${ (isRect || (obj.sculpt?.points && obj.sculpt.points.length >= 3)) ? `
        <div class="prop-row" ${ (obj.sculpt?.points && obj.sculpt.points.length >= 3) ? 'style="opacity:0.4;" title="Indisponible pour les formes sculptées"' : '' }>
          <label title="Adoucissement des coins">⌒</label>
          <input type="range" id="comp-shape-radius" class="comp-slider-sm" ${ (obj.sculpt?.points && obj.sculpt.points.length >= 3) ? 'disabled' : '' } min="0" max="100" step="1" value="${radius}" style="flex:1;">
          <span class="unit" id="comp-shape-radius-val">${radius}</span>
        </div>
        ` : '' }
        <div class="prop-row">
          <label title="Opacité">◐</label>
          <input type="range" id="comp-shape-opacity" class="comp-slider-sm" min="0" max="100" step="1" value="${Math.round((obj.opacity ?? 1) * 100)}" style="flex:1;">
          <span class="unit" id="comp-shape-opacity-val">${Math.round((obj.opacity ?? 1) * 100)}</span>
          <button class="comp-reset comp-reset-sm" data-reset="op" title="Réinitialiser l'opacité">↺</button>
        </div>
        <div class="prop-row">
          <label title="Flou">≋</label>
          <input type="range" id="comp-shape-blur" class="comp-slider-sm" min="0" max="100" step="0.5" value="${obj.blur || 0}" style="flex:1;">
          <span class="unit" id="comp-shape-blur-val">${obj.blur || 0}</span>
          <button class="comp-reset comp-reset-sm" data-reset="blu" title="Réinitialiser le flou">↺</button>
        </div>
      `;

      this.propsEl.querySelector('#comp-shape-color').addEventListener('input', (e) => {
        obj.color = e.target.value;
        this.store.update(() => { c.modified = true; });
        this.render(this.store.getState());
      });
      this.propsEl.querySelector('#comp-shape-width').addEventListener('change', (e) => {
        obj.width = Math.max(1, +e.target.value || 1);
        this.store.update(() => { c.modified = true; });
        this.render(this.store.getState());
      });
            const shapeStyleSel = this.propsEl.querySelector('#comp-shape-style');
      if (shapeStyleSel) {
        shapeStyleSel.addEventListener('change', (e) => {
          obj.lineStyle = e.target.value;
          this.store.update(() => { c.modified = true; });
          this.render(this.store.getState());
        });
      }

      const fillInput = this.propsEl.querySelector('#comp-shape-fill');
      const transparentInput = this.propsEl.querySelector('#comp-shape-transparent');
      if (fillInput) {
        fillInput.addEventListener('input', (e) => {
          obj.fill = e.target.value;
          if (transparentInput) transparentInput.checked = false;
          this.store.update(() => { c.modified = true; });
          this.render(this.store.getState());
        });
      }
      if (transparentInput) {
        transparentInput.addEventListener('change', (e) => {
          obj.fill = e.target.checked ? 'none' : (fillInput ? fillInput.value : '#ffffff');
          this.store.update(() => { c.modified = true; });
          this.render(this.store.getState());
        });
      }

      const radiusInput = this.propsEl.querySelector('#comp-shape-radius');
      if (radiusInput) {
        radiusInput.addEventListener('input', (e) => {
          obj.radius = +e.target.value;
          const lbl = this.propsEl.querySelector('#comp-shape-radius-val');
          if (lbl) lbl.textContent = e.target.value;
          const g = this.svgEl.querySelector(`[data-object-id="${obj.id}"]`);
          if (g) {
            const p = g.querySelector('path');
            if (p) p.setAttribute('d', this._buildShapePath(obj.shape, { x: obj.x1, y: obj.y1 }, { x: obj.x2, y: obj.y2 }, obj.radius));
          }
        });
        radiusInput.addEventListener('change', () => {
          this.store.update(() => { c.modified = true; });
        });
      }

      // (Handlers #comp-del / #comp-obj-up / #comp-obj-down retirés :
      //  leurs boutons ont été supprimés du HTML. La suppression passe
      //  par le tiroir Actions ; l'ordre des cases par le panneau
      //  "Pile de cases" de Planche.)

      // Rotation : slider + input number synchronisés.
      // applyRotation() factorise la logique commune (normalisation,
      // sync slider, update SVG) pour ne pas dupliquer 15 lignes.
      const rotSlider = this.propsEl.querySelector('#comp-obj-rotation');
      const rotNumber = this.propsEl.querySelector('#comp-obj-rotation-input');

      const applyRotation = (value, syncNumber) => {
        let v = +value;
        if (isNaN(v)) v = 0;
        // Normalise dans [0, 360) : 360 → 0, -10 → 350.
        v = ((v % 360) + 360) % 360;
        obj.rotation = v;
        if (rotSlider) rotSlider.value = v;
        // On ne synchronise le champ number QUE si la valeur vient
        // du slider. Si elle vient du champ lui-même, l'écraser
        // pendant la frappe repositionnerait le curseur à chaque
        // caractère (pénible pour taper "180").
        if (syncNumber && rotNumber) rotNumber.value = Math.round(v);
        // Mise à jour visuelle ciblée (couche overflow + principale)
        const allGs = this.svgEl.querySelectorAll(`.comp-obj-g[data-object-id="${obj.id}"]`);
        const bbox = this._getObjectBBox(obj);
        const cx = bbox.x + bbox.w / 2;
        const cy = bbox.y + bbox.h / 2;
        for (const gEl of allGs) {
          if (obj.rotation) {
            gEl.setAttribute('transform', `rotate(${obj.rotation} ${cx} ${cy})`);
          } else {
            gEl.removeAttribute('transform');
          }
        }
        return v;
      };

      if (rotSlider) {
        rotSlider.addEventListener('input', (e) => applyRotation(e.target.value, true));
        rotSlider.addEventListener('change', () => {
          this.store.update(() => { c.modified = true; });
        });
      }

      if (rotNumber) {
        // Pendant la frappe : on applique au SVG et au slider, mais
        // on ne réécrit PAS rotNumber.value (le curseur reste stable).
        rotNumber.addEventListener('input', (e) => applyRotation(e.target.value, false));
        // À la validation (Entrée, blur) : on normalise l'affichage
        // du champ avec la valeur finale (ex : "400" → "40").
        rotNumber.addEventListener('change', () => {
          const v = ((obj.rotation % 360) + 360) % 360;
          obj.rotation = v;
          rotNumber.value = Math.round(v);
          if (rotSlider) rotSlider.value = v;
          this.store.update(() => { c.modified = true; });
        });
      }

      const flipH = this.propsEl.querySelector('#comp-flip-h');
      const flipV = this.propsEl.querySelector('#comp-flip-v');
      if (flipH) flipH.addEventListener('click', () => this.flipObject(obj.id, 'h'));
      if (flipV) flipV.addEventListener('click', () => this.flipObject(obj.id, 'v'));

      this.propsEl.querySelectorAll('.comp-reset').forEach(btn => {
        btn.addEventListener('click', () => {
          const key = btn.dataset.reset;
          switch (key) {
            case 'rotation': obj.rotation = 0; break;
            case 'op':       obj.opacity = 1; break;
            case 'blu':      obj.blur = 0; break;
          }
          this.store.update(() => { c.modified = true; });
          this.render(this.store.getState());
        });
      });

      const sculptBtn = this.propsEl.querySelector('#comp-sculpt-toggle');
      if (sculptBtn) {
        sculptBtn.addEventListener('click', () => {
          this.store.update(() => {
            if (!obj.sculpt) obj.sculpt = { active: false, points: null };
            obj.sculpt.active = !obj.sculpt.active;
            if (obj.sculpt.active && !obj.sculpt.points) {
              obj.sculpt.points = this._initSculptPoints(obj);
            }
            c.modified = true;
          });
          this.render(this.store.getState());
        });
      }

      const resetBtn = this.propsEl.querySelector('#comp-sculpt-reset');
      if (resetBtn) {
        resetBtn.addEventListener('click', () => {
          this.store.update(() => {
            obj.sculpt = { active: false, points: null };
            c.modified = true;
          });
          this.render(this.store.getState());
        });
      }

      const closeArcBtn = this.propsEl.querySelector('#comp-arc-close');
      if (closeArcBtn) {
        closeArcBtn.addEventListener('click', () => {
          this.store.update(() => {
            obj.arc = null;
            c.modified = true;
          });
          this.render(this.store.getState());
        });
      }
      const sectorBtn = this.propsEl.querySelector('#comp-arc-sector');
      if (sectorBtn) {
        sectorBtn.addEventListener('click', () => {
          this.store.update(() => {
            if (obj.arc) obj.arc.closeSector = true;
            c.modified = true;
          });
          this.render(this.store.getState());
        });
      }
      const unsectorBtn = this.propsEl.querySelector('#comp-arc-unsector');
      if (unsectorBtn) {
        unsectorBtn.addEventListener('click', () => {
          this.store.update(() => {
            if (obj.arc) delete obj.arc.closeSector;
            c.modified = true;
          });
          this.render(this.store.getState());
        });
      }

      const opacInput = this.propsEl.querySelector('#comp-shape-opacity');
      opacInput.addEventListener('input', (e) => {
        obj.opacity = +e.target.value / 100;
        this.propsEl.querySelector('#comp-shape-opacity-val').textContent = e.target.value;
        const allGs = this.svgEl.querySelectorAll(`.comp-obj-g[data-object-id="${obj.id}"]`);
        for (const g of allGs) {
          g.setAttribute('opacity', obj.opacity);
        }
      });
      opacInput.addEventListener('change', () => {
        this.store.update(() => { c.modified = true; });
      });

      const blurInput = this.propsEl.querySelector('#comp-shape-blur');
      let _shapePendingBlur = null;
      let _shapeRafId = null;
      const applyShapeBlurNow = () => {
        _shapeRafId = null;
        if (_shapePendingBlur == null) return;
        const allGs = this.svgEl.querySelectorAll(`.comp-obj-g[data-object-id="${obj.id}"]`);
        for (const g of allGs) {
          g.querySelectorAll('path').forEach(p => {
            const stroke = p.getAttribute('stroke');
            if (stroke && stroke !== 'transparent') {
              if (_shapePendingBlur > 0) this._attachBlurFilter(p, obj);
              else p.removeAttribute('filter');
            }
          });
        }
        _shapePendingBlur = null;
      };
      blurInput.addEventListener('input', (e) => {
        obj.blur = +e.target.value;
        // Label mis à jour instantanément (retour visuel immédiat)
        this.propsEl.querySelector('#comp-shape-blur-val').textContent = e.target.value;
        // Rendu du filtre throttlé à une fois par frame
        _shapePendingBlur = obj.blur;
        if (_shapeRafId == null) _shapeRafId = requestAnimationFrame(applyShapeBlurNow);
      });
      blurInput.addEventListener('change', () => {
        this.store.update(() => { c.modified = true; });
      });

      return;
    }

    // ============================================================
    // IMAGE
    // ============================================================
    const f = obj.filters || {};
    const bri = f.brightness ?? 100;
    const con = f.contrast ?? 100;
    const sat = f.saturate ?? 100;
    const blu = f.blur ?? 0;
    const op  = obj.opacity ?? 1;
    const gra = f.grayscale ? 'checked' : '';
    const sep = f.sepia ? 'checked' : '';

    // Conditions d'activation des boutons Ajuster / Marge / Recadrer.
    // - Si la case est cadenassée : "Ajuster la case à l'image" et
    //   "Ajouter 5 px de marge" sont désactivés (ils modifient la case).
    // - "Ajuster l'image à la case" reste actif (il ne change QUE l'image).
    const cLocked = !!c.locked;
    const canFit = !obj.rotation && !cLocked;
    const canCropToCase = !obj.rotation;
    const _lm = obj.x;
    const _tm = obj.y;
    const _rm = c.w - (obj.x + obj.w);
    const _bm = c.h - (obj.y + obj.h);
    const _tolM = 2;
    const _marginSym = (
      Math.abs(_lm - _tm) < _tolM &&
      Math.abs(_lm - _rm) < _tolM &&
      Math.abs(_lm - _bm) < _tolM
    );
    const canMargin = !obj.rotation && _marginSym && !cLocked;

    this.propsEl.innerHTML = `
      <h4 style="font-size:12px;text-transform:uppercase;color:#4a4a55;margin-bottom:6px;">Réglages</h4>
      <div class="prop-row" style="gap:4px;">
        <label title="Rotation" style="order:0;min-width:0;">↻</label>
        <input type="range" id="comp-rotation" class="comp-slider-sm" min="0" max="360" step="1" value="${obj.rotation || 0}" style="order:1;flex:1;min-width:0;">
        <span class="unit" id="comp-rotation-val" style="order:2;">${obj.rotation || 0}°</span>
        <button class="comp-reset comp-reset-sm" data-reset="rotation" title="Réinitialiser la rotation" style="order:3;">↺</button>
      </div>
      <div class="prop-row" style="gap:4px;">
        <label title="Retournement" style="order:0;min-width:0;">⇄</label>
        <button id="comp-flip-h" title="Retourner horizontalement" style="order:1;flex:1;padding:4px 8px;font-size:12px;">↔</button>
        <button id="comp-flip-v" title="Retourner verticalement" style="order:2;flex:1;padding:4px 8px;font-size:12px;">↕</button>
      </div>
      <div class="prop-row" style="gap:4px;">
        <label title="Opacité" style="order:0;min-width:0;">◐</label>
        <input type="range" id="comp-op" class="comp-slider-sm" min="0" max="100" step="1" value="${Math.round(op * 100)}" style="order:1;flex:1;min-width:0;">
        <span class="unit" id="comp-op-val" style="order:2;">${Math.round(op * 100)}</span>
        <button class="comp-reset comp-reset-sm" data-reset="op" title="Réinitialiser l'opacité" style="order:3;">↺</button>
      </div>
      <div class="prop-row" style="gap:4px;">
        <label title="Luminosité" style="order:0;min-width:0;">☀</label>
        <input type="range" id="comp-bri" class="comp-slider-sm" min="0" max="200" step="1" value="${bri}" style="order:1;flex:1;min-width:0;">
        <span class="unit" id="comp-bri-val" style="order:2;">${bri}</span>
        <button class="comp-reset comp-reset-sm" data-reset="bri" title="Réinitialiser la luminosité" style="order:3;">↺</button>
      </div>
      <div class="prop-row" style="gap:4px;">
        <label title="Contraste" style="order:0;min-width:0;">◑</label>
        <input type="range" id="comp-con" class="comp-slider-sm" min="0" max="200" step="1" value="${con}" style="order:1;flex:1;min-width:0;">
        <span class="unit" id="comp-con-val" style="order:2;">${con}</span>
        <button class="comp-reset comp-reset-sm" data-reset="con" title="Réinitialiser le contraste" style="order:3;">↺</button>
      </div>
      <div class="prop-row" style="gap:4px;">
        <label title="Saturation" style="order:0;min-width:0;">◒</label>
        <input type="range" id="comp-sat" class="comp-slider-sm" min="0" max="200" step="1" value="${sat}" style="order:1;flex:1;min-width:0;">
        <span class="unit" id="comp-sat-val" style="order:2;">${sat}</span>
        <button class="comp-reset comp-reset-sm" data-reset="sat" title="Réinitialiser la saturation" style="order:3;">↺</button>
      </div>
      <div class="prop-row" style="gap:4px;">
        <label title="Flou" style="order:0;min-width:0;">≋</label>
        <input type="range" id="comp-blu" class="comp-slider-sm" min="0" max="40" step="0.5" value="${blu}" style="order:1;flex:1;min-width:0;">
        <span class="unit" id="comp-blu-val" style="order:2;">${blu}</span>
        <button class="comp-reset comp-reset-sm" data-reset="blu" title="Réinitialiser le flou" style="order:3;">↺</button>
      </div>
      <div class="prop-row" style="gap:8px;margin-top:6px;">
        <label style="font-size:11px;display:flex;align-items:center;gap:4px;width:auto;">
          <input type="checkbox" id="comp-gra" ${gra}> N&amp;B
        </label>
        <label style="font-size:11px;display:flex;align-items:center;gap:4px;width:auto;">
          <input type="checkbox" id="comp-sep" ${sep}> Sépia
        </label>
      </div>
      <div class="prop-row" style="margin-top:6px;">
        <button id="comp-reset-filters" title="Réinitialiser tous les réglages" style="flex:1;padding:4px 6px;border:1px solid #dcdce0;border-radius:4px;background:#f0f0f3;cursor:pointer;font-size:11px;">↺ Réinitialiser les réglages</button>
      </div>
    `;

    const updateFilters = () => {
      if (!obj.filters) obj.filters = {};
      obj.filters.brightness = +this.propsEl.querySelector('#comp-bri').value;
      obj.filters.contrast   = +this.propsEl.querySelector('#comp-con').value;
      obj.filters.saturate   = +this.propsEl.querySelector('#comp-sat').value;
      obj.filters.blur       = +this.propsEl.querySelector('#comp-blu').value;
      obj.filters.grayscale  = this.propsEl.querySelector('#comp-gra').checked;
      obj.filters.sepia      = this.propsEl.querySelector('#comp-sep').checked;
      this.propsEl.querySelector('#comp-bri-val').textContent = obj.filters.brightness;
      this.propsEl.querySelector('#comp-con-val').textContent = obj.filters.contrast;
      this.propsEl.querySelector('#comp-sat-val').textContent = obj.filters.saturate;
      this.propsEl.querySelector('#comp-blu-val').textContent = obj.filters.blur;

      const allGs = this.svgEl.querySelectorAll(`.comp-obj-g[data-object-id="${obj.id}"]`);
      for (const g of allGs) {
        g.querySelectorAll('image').forEach(imgEl => {
          const parts = [];
          const ff = obj.filters;
          if (ff.brightness !== 100) parts.push(`brightness(${ff.brightness}%)`);
          if (ff.contrast !== 100)   parts.push(`contrast(${ff.contrast}%)`);
          if (ff.saturate !== 100)   parts.push(`saturate(${ff.saturate}%)`);
          if (ff.blur > 0)           parts.push(`blur(${ff.blur}px)`);
          if (ff.grayscale)          parts.push(`grayscale(100%)`);
          if (ff.sepia)              parts.push(`sepia(80%)`);
          imgEl.style.filter = parts.join(' ');
        });
      }
    };

    ['#comp-bri','#comp-con','#comp-sat','#comp-blu'].forEach(sel => {
      this.propsEl.querySelector(sel).addEventListener('input', updateFilters);
    });
    ['#comp-gra','#comp-sep'].forEach(sel => {
      this.propsEl.querySelector(sel).addEventListener('change', updateFilters);
    });
    ['#comp-bri','#comp-con','#comp-sat','#comp-blu','#comp-gra','#comp-sep'].forEach(sel => {
      this.propsEl.querySelector(sel).addEventListener('change', () => {
        this.store.update(() => { c.modified = true; });
      });
    });

    const rotInput = this.propsEl.querySelector('#comp-rotation');
    if (rotInput) {
      rotInput.addEventListener('input', (e) => {
        obj.rotation = +e.target.value;
        this.propsEl.querySelector('#comp-rotation-val').textContent = e.target.value + '°';
        const allGs = this.svgEl.querySelectorAll(`.comp-obj-g[data-object-id="${obj.id}"]`);
        const cx = obj.w / 2;
        const cy = obj.h / 2;
        const sx = obj.flipH ? -1 : 1;
        const sy = obj.flipV ? -1 : 1;
        const rot = obj.rotation || 0;
        for (const gEl of allGs) {
          gEl.setAttribute('transform',
            `translate(${obj.x} ${obj.y}) translate(${cx} ${cy}) scale(${sx} ${sy}) rotate(${rot}) translate(${-cx} ${-cy})`);
        }
      });
      rotInput.addEventListener('change', () => {
        this.store.update(() => { c.modified = true; });
      });
    }

    const flipH = this.propsEl.querySelector('#comp-flip-h');
    const flipV = this.propsEl.querySelector('#comp-flip-v');
    if (flipH) flipH.addEventListener('click', () => this.flipObject(obj.id, 'h'));
    if (flipV) flipV.addEventListener('click', () => this.flipObject(obj.id, 'v'));

    const opInput = this.propsEl.querySelector('#comp-op');
    opInput.addEventListener('input', (e) => {
      obj.opacity = +e.target.value / 100;
      this.propsEl.querySelector('#comp-op-val').textContent = e.target.value;
      const allGs = this.svgEl.querySelectorAll(`.comp-obj-g[data-object-id="${obj.id}"]`);
      for (const g of allGs) {
        g.setAttribute('opacity', obj.opacity);
      }
    });
    opInput.addEventListener('change', () => {
      this.store.update(() => { c.modified = true; });
    });

    this.propsEl.querySelector('#comp-reset-filters').addEventListener('click', () => {
      obj.filters = {};
      obj.opacity = 1;
      this.store.update(() => { c.modified = true; });
      this.render(this.store.getState());
    });

        this.propsEl.querySelectorAll('.comp-reset').forEach(btn => {
        btn.addEventListener('click', () => {
          const key = btn.dataset.reset;
          if (!obj.filters) obj.filters = {};
          switch (key) {
            case 'rotation': obj.rotation = 0; break;
            case 'op':       obj.opacity = 1; break;
            case 'bri':      obj.filters.brightness = 100; break;
            case 'con':      obj.filters.contrast = 100; break;
            case 'sat':      obj.filters.saturate = 100; break;
            case 'blu':      obj.filters.blur = 0; break;
          }
          this.store.update(() => { c.modified = true; });
          this.render(this.store.getState());
        });
      });
  },

  // ----------------------------------------------------------
  // EXPORT DE LA CASE VERS L'ALBUM
  //
  // Transforme le contenu de la case courante en image PNG
  // archivée dans l'Album, réutilisable plus tard.
  //
  // - Rendu clippé à la forme exacte de la case (rect, ovale,
  //   polygone sculpté avec adoucissement)
  // - Fond transparent (les pixels hors de la forme restent
  //   transparents → l'asset peut être posé sur n'importe quel
  //   fond sans faire de "carré blanc")
  // - Tous les objets visibles de tous les calques visibles
  //   sont rendus, avec transformations et filtres
  // ----------------------------------------------------------
  async _exportCaseToAlbum() {
    if (!this.currentCaseId) {
      this._showCompToast('Aucune case ouverte.');
      return;
    }
    const c = this.store.getCase(this.currentCaseId);
    if (!c) return;

    // Vérifie que la case contient au moins un objet visible
    const hasContent = (c.layers || []).some(
      l => (l.objects || []).some(o => o.visible !== false)
    );
    if (!hasContent) {
      this._showCompToast('La case est vide — rien à exporter.');
      return;
    }

    try {
      // 1. Construit un SVG propre (sans UI, sans hitbox)
      const svg = this._buildCaseSvgForExport(c);

      // 2. Inline les images (blob → data URL) pour rendre le SVG
      //    autonome (un blob URL n'est valide que dans la page).
      await this._inlineImagesInSvg(svg);

      // 3. Sérialise en string
      const svgString = new XMLSerializer().serializeToString(svg);
      const svgBlob = new Blob([svgString], { type: 'image/svg+xml;charset=utf-8' });
      const svgUrl = URL.createObjectURL(svgBlob);

      // 4. Charge le SVG comme image
      const img = await new Promise((resolve, reject) => {
        const im = new Image();
        im.onload = () => resolve(im);
        im.onerror = () => reject(new Error('Impossible de rendre la case en image.'));
        im.src = svgUrl;
      });

      // 5. Dessine sur un canvas transparent à résolution ×N.
      //
      // On calcule un facteur d'échelle pour viser au minimum
      // 1600 px sur le plus grand côté de l'image finale, sans
      // jamais dépasser ×3 (au-delà, le gain de qualité est
      // marginal et le poids du PNG explose).
      //
      // Exemples :
      // - Case 400 × 300 → ×3 → 1200 × 900
      // - Case 800 × 600 → ×2 → 1600 × 1200
      // - Case 1600 × 1200 → ×1 → 1600 × 1200 (déjà assez grand)
      //
      // Le SVG est rasterisé à cette résolution par drawImage :
      // plus le canvas est grand, plus le rendu SVG est net.
      const TARGET_LONG_SIDE = 1600;
      const MAX_SCALE = 3;
      const maxDim = Math.max(c.w, c.h);
      const scale = Math.max(1, Math.min(MAX_SCALE, TARGET_LONG_SIDE / maxDim));

      const canvas = document.createElement('canvas');
      canvas.width = Math.round(c.w * scale);
      canvas.height = Math.round(c.h * scale);
      const ctx = canvas.getContext('2d');
      // ctx.scale permet de dessiner avec les dimensions LOGIQUES
      // (0 à c.w, 0 à c.h) alors que le canvas a une résolution
      // PHYSIQUE multipliée par scale. Résultat : netteté ×scale.
      ctx.scale(scale, scale);
      ctx.drawImage(img, 0, 0, c.w, c.h);

      URL.revokeObjectURL(svgUrl);

      // 6. Convertit en blob PNG
      const pngBlob = await new Promise((resolve) =>
        canvas.toBlob(resolve, 'image/png')
      );
      if (!pngBlob) throw new Error('Échec de la conversion en PNG.');

      // 7. Crée l'asset dans l'Album
      const src = URL.createObjectURL(pngBlob);
      const baseName = this._generateCaseExportName(c);
      const finalName = this._generateUniqueAssetName(baseName);

      const asset = {
        id: crypto.randomUUID(),
        name: finalName,
        boxId: null,
        tags: ['case-export'],
        src,
        currentSrc: src,
        variantOf: null,
        variants: [],
        usageCount: 0,
        source: 'case-export',
        created: Date.now(),
        modified: Date.now()
      };

      this.store.update(s => {
        // Auto-classement : les exports de case vont dans la
        // boîte "Créées pour l'histoire", comme les images découpées.
        const auto = s.boxes?.find(b => b.type === 'auto');
        if (auto) asset.boxId = auto.id;
        s.assets.push(asset);
      });

      this.eventBus.emit('library:import', { count: 1 });
      this._showCompToast(`Case exportée : « ${finalName} »`);
    } catch (err) {
      console.error('[comp] erreur export case', err);
      this._showCompToast('Erreur : ' + err.message);
    }
  },

  // ----------------------------------------------------------
  // Construit un SVG autonome du contenu d'une case.
  // - Pas de handles, pas de hitbox, pas de frame de sélection
  // - Contenu clippé à la forme exacte de la case
  // - Filtres SVG (blur) référencés copiés dans les defs locaux
  // - Pas de fond : les pixels hors de la forme restent transparents
  // ----------------------------------------------------------
  _buildCaseSvgForExport(c) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('xmlns', SVG_NS);
    svg.setAttribute('xmlns:xlink', 'http://www.w3.org/1999/xlink');
    svg.setAttribute('viewBox', `0 0 ${c.w} ${c.h}`);
    svg.setAttribute('width', c.w);
    svg.setAttribute('height', c.h);

    const defs = document.createElementNS(SVG_NS, 'defs');
    const clipPath = document.createElementNS(SVG_NS, 'clipPath');
    clipPath.setAttribute('id', 'case-export-clip');
    clipPath.setAttribute('clipPathUnits', 'userSpaceOnUse');
    const clipShape = document.createElementNS(SVG_NS, 'path');
    clipShape.setAttribute('d', this._buildCasePathD(c));
    clipPath.appendChild(clipShape);
    defs.appendChild(clipPath);
    svg.appendChild(defs);

    const content = document.createElementNS(SVG_NS, 'g');
    content.setAttribute('clip-path', 'url(#case-export-clip)');

    const layers = [...(c.layers || [])].sort((a, b) => a.order - b.order);
    for (const layer of layers) {
      if (layer.visible === false) continue;
      const gLayer = document.createElementNS(SVG_NS, 'g');
      gLayer.setAttribute('opacity', layer.opacity ?? 1);
      for (const obj of layer.objects || []) {
        if (obj.visible === false) continue;
        // renderOnly = true : pas de hitbox, pas de handles, pas de frame.
        // Les transformations (rotation, flip, position) sont conservées.
        const gObj = this._buildObjectNode(obj, layer, true);
        gLayer.appendChild(gObj);
      }
      content.appendChild(gLayer);
    }
    svg.appendChild(content);

    // Copie des filtres SVG référencés (blur sur shapes et strokes).
    // Ces filtres ont été créés par _attachBlurFilter dans le SVG
    // du stage (this.svgEl) ; il faut les dupliquer dans nos defs
    // pour que le SVG sérialisé soit autonome.
    const usedFilters = new Set();
    content.querySelectorAll('[filter]').forEach(el => {
      const f = el.getAttribute('filter');
      const m = f.match(/url\(#([^)]+)\)/);
      if (m) usedFilters.add(m[1]);
    });
    for (const filterId of usedFilters) {
      const filterEl = this.svgEl.querySelector('#' + filterId);
      if (filterEl) {
        defs.appendChild(filterEl.cloneNode(true));
      }
    }

    return svg;
  },

  // ----------------------------------------------------------
  // Inline toutes les <image href="blob:..."> d'un SVG en
  // <image href="data:...">. Nécessaire avant sérialisation :
  // un blob URL n'est valide que dans le contexte de la page,
  // pas dans un SVG chargé comme image via un nouveau contexte.
  // ----------------------------------------------------------
  async _inlineImagesInSvg(svgEl) {
    const images = Array.from(svgEl.querySelectorAll('image'));
    await Promise.all(images.map(async (img) => {
      const href = img.getAttribute('href')
                || img.getAttributeNS('http://www.w3.org/1999/xlink', 'href');
      if (!href) return;
      if (href.startsWith('data:')) return;  // déjà inline

      try {
        const blob = await fetch(href).then(r => r.blob());
        const dataUrl = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result);
          reader.onerror = () => reject(reader.error);
          reader.readAsDataURL(blob);
        });
        img.setAttribute('href', dataUrl);
        img.setAttributeNS('http://www.w3.org/1999/xlink', 'href', dataUrl);
      } catch (e) {
        console.warn('[comp] impossible d\'inliner l\'image', href, e);
      }
    }));
  },

  // ----------------------------------------------------------
  // Génère un nom d'asset parlant pour une case exportée.
  // Format : "Case <N> (<nom de page>)" où N est le numéro
  // dans la pile (comme affiché sur le badge).
  // ----------------------------------------------------------
  _generateCaseExportName(c) {
    const page = this.store.getCurrentPage();
    const pageName = (page && page.name) || 'Page';
    const cases = (page && page.cases) || [];
    const sorted = [...cases].sort((a, b) => {
      const az = typeof a.zIndex === 'number' ? a.zIndex : 0;
      const bz = typeof b.zIndex === 'number' ? b.zIndex : 0;
      return bz - az;
    });
    const idx = sorted.findIndex(cc => cc.id === c.id);
    const num = idx >= 0 ? idx + 1 : cases.length;
    return `Case ${num} (${pageName})`;
  },

  // ----------------------------------------------------------
  // Garantit un nom d'asset unique dans la Bibliothèque.
  // ----------------------------------------------------------
  _generateUniqueAssetName(baseName) {
    const existing = new Set(this.store.getState().assets.map(a => a.name));
    if (!existing.has(baseName)) return baseName;
    let i = 2;
    while (existing.has(`${baseName} (${i})`)) i++;
    return `${baseName} (${i})`;
  },

  // ----------------------------------------------------------
  // Petit toast local (Comp n'avait pas de système de notification).
  // ----------------------------------------------------------
  _showCompToast(message) {
    const old = document.querySelector('.comp-toast');
    if (old) old.remove();

    const t = document.createElement('div');
    t.className = 'comp-toast';
    t.textContent = message;
    document.body.appendChild(t);

    setTimeout(() => {
      t.classList.add('fade-out');
      setTimeout(() => t.remove(), 400);
    }, 3000);
  }
};

// Petite fonction d'échappement HTML pour les libellés
function escapeHtmlComp(str) {
  const div = document.createElement('div');
  div.textContent = String(str);
  return div.innerHTML;
}
export default CompModule;