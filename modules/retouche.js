    // ============================================================
// Module Retouche — V1
// Détourage automatique (RMBG-1.4 via Transformers.js)
// ============================================================

import * as Toon from '../libs/image-to-toon/index.js';

const RetoucheModule = {
  container: null,
  store: null,
  eventBus: null,



  // État
  isProcessing: false,

  // Outil main (pan) : quand true, un clic-glissé sur l'image
  // déplace la vue (scroll du stage) au lieu de sélectionner.
  _panMode: false,

  // Gomme : mode actif, canvas de travail, options de brosse.
  _eraserActive: false,
  _eraserCanvas: null,
  _eraserCtx: null,
  _eraserBrushShape: 'circle',
  _eraserBrushSize: 30,
  _eraserBrushHardness: 100,
  _eraserDrawing: false,
  _eraserLastPt: null,

  // Onglets : tableau de { id, name, imageSource, imageName, resultBlob,
  //                        _originalBlob, _originalName, _originalSize,
  //                        _originalLastModified, _currentAssetId, _history,
  //                        _activeGuide, filterValues }
  _tabs: [],
  _activeTabId: null,
  _maxTabs: 8,
  _busy: false,

  // Raccourci vers l'onglet actif (null si aucun)
  get _activeTab() {
    if (!this._activeTabId) return null;
    return this._tabs.find(t => t.id === this._activeTabId) || null;
  },

  // --- Accesseurs compatibilité : les méthodes existantes continuent
  // d'utiliser this.imageSource, this._history, etc. sans modification ---

  get imageSource() { return this._activeTab ? this._activeTab.imageSource : null; },
  set imageSource(v) { if (this._activeTab) this._activeTab.imageSource = v; },

  get imageName() { return this._activeTab ? this._activeTab.imageName : ''; },
  set imageName(v) { if (this._activeTab) this._activeTab.imageName = v; },

  get resultBlob() { return this._activeTab ? this._activeTab.resultBlob : null; },
  set resultBlob(v) { if (this._activeTab) this._activeTab.resultBlob = v; },

  get _originalBlob() { return this._activeTab ? this._activeTab._originalBlob : null; },
  set _originalBlob(v) { if (this._activeTab) this._activeTab._originalBlob = v; },

  get _originalName() { return this._activeTab ? this._activeTab._originalName : ''; },
  set _originalName(v) { if (this._activeTab) this._activeTab._originalName = v; },

  get _currentAssetId() { return this._activeTab ? this._activeTab._currentAssetId : null; },
  set _currentAssetId(v) { if (this._activeTab) this._activeTab._currentAssetId = v; },

  get _history() { return this._activeTab ? this._activeTab._history : []; },
  set _history(v) { if (this._activeTab) this._activeTab._history = v; },

  // Pile redo (symétrique de _history). Alimentée par undo(),
  // vidée par toute nouvelle action.
  get _redo() { return this._activeTab ? this._activeTab._redo : []; },
  set _redo(v) { if (this._activeTab) this._activeTab._redo = v; },

  get _activeGuide() { return this._activeTab ? this._activeTab._activeGuide : null; },
  set _activeGuide(v) { if (this._activeTab) this._activeTab._activeGuide = v; },

  // Éléments DOM
  stageEl: null,
  videoEl: null,
  controlsEl: null,
  statusEl: null,
  infoEl: null,
  infoNameEl: null,
  infoSizeEl: null,
  infoDimsEl: null,

  // Pipeline Transformers.js (gardé en mémoire après le 1er chargement)
  _bgPipeline: null,

  // ----------------------------------------------------------
  // INIT
  // ----------------------------------------------------------
  init(container, store, eventBus) {
    this.container = container;
    this.store = store;
    this.eventBus = eventBus;

    this.renderLayout();
    this.attachEvents();

    // Gestion des onglets (une session = un onglet par image ouverte)
    this._tabs = [];
    this._activeTabId = null;
    this._maxTabs = 8;

    // Guide "zone visible dans la case" : reçu depuis Comp ou Planche.
    this._pendingGuide = null;
    this._guideOverlay = null;
    this._activeGuide = null;
    this._guideToggleBtn = null;

    this.eventBus.on('retouche:open-request', async ({ assetId, guide, caseId, objectId }) => {
      if (!assetId) return;
      this._pendingGuide = guide || null;

      // Si on n'est pas encore sur l'espace Retouche, on attend
      // qu'il devienne actif avant de charger l'image. Sinon,
      // stageEl.clientWidth vaut 0 (display: none), et le fit
      // échoue silencieusement (l'image reste invisible jusqu'au
      // prochain render/changement d'onglet).
      const activeSpace = this.store.getState().ui.activeSpace;
      if (activeSpace !== 'retouche') {
        await new Promise(resolve => {
          const off = this.eventBus.on('space:changed', ({ space }) => {
            if (space === 'retouche') {
              off();
              // Attend DEUX frames après le basculement pour que
              // le navigateur ait calculé les dimensions réelles
              // de .retouche-stage (sinon clientWidth = 0 et le
              // fit échoue).
              requestAnimationFrame(() => requestAnimationFrame(resolve));
            }
          });
        });
      }

      this.loadAssetById(assetId, {
        caseId: caseId || null,
        objectId: objectId || null
      });
    });

    // --- Auto-save AVANT de quitter l'espace Retouche ---
    // On utilise `space:will-change` (émis par app.js AVANT la
    // bascule) et on await l'auto-save. Conséquence : les modales
    // éventuelles (propagation, choix remplacer/créer) s'affichent
    // pendant qu'on est encore visuellement sur Retouche, ce qui
    // est bien plus cohérent pour l'utilisateur.
    // Le flag _autoSaving empêche les exécutions concurrentes si
    // l'utilisateur clique plusieurs fois rapidement sur des onglets.
    this._autoSaving = false;
    this.eventBus.on('space:will-change', async ({ from, to }) => {
      if (from !== 'retouche' || to === 'retouche') return;

      // Si une sauvegarde est déjà en cours (double-clic rapide
      // sur deux onglets), on attend qu'elle finisse avant de
      // laisser passer la bascule. Sinon on créerait deux
      // auto-saves concurrentes qui se marcheraient dessus.
      while (this._autoSaving) {
        await new Promise(r => setTimeout(r, 100));
      }

      // Si une gomme est en cours, on l'abandonne (l'utilisateur
      // doit cliquer "Appliquer" pour la valider, comme pour un
      // crop). On ne veut pas qu'une gomme à moitié finie parte
      // dans l'auto-save.
      if (this._eraserActive) {
        this._cleanupEraser();
      }

      this._autoSaving = true;
      try {
        await this._autoSaveAllDirtyTabs();
      } catch (err) {
        console.error('[retouche] erreur auto-save sortie espace', err);
      } finally {
        this._autoSaving = false;
      }
    });

    // --- Re-fit à l'entrée dans l'espace Retouche ---
    this.eventBus.on('space:changed', ({ space }) => {
      if (space === 'retouche') {
        // On attend le prochain frame pour que le DOM reprenne ses dimensions
        requestAnimationFrame(() => {
          if (this._activeTab && this._activeTab._zoomMode === 'fit') {
            this.fitToWindow();
          }
        });
      }
    });

    // --- Initialisation du zoom ---
    this.zoom = 1;
    const zoomBar = this.container.querySelector('.retouche-zoom-bar');
    if (zoomBar) {
      zoomBar.addEventListener('click', (e) => {
        const btn = e.target.closest('button[data-retouche-zoom]');
        if (!btn) return;
        const action = btn.dataset.retoucheZoom;
        if (action === 'fit') { this.fitToWindow(); return; }
        if (action === 'pan') {
          // Toggle du mode main
          this._togglePanMode();
          return;
        }
        let newZoom;
        if (action === 'in') newZoom = this.zoom * 1.2;
        else if (action === 'out') newZoom = this.zoom / 1.2;
        else if (action === 'reset') newZoom = 1;
        else return;
        // On passe isManual = true car c'est l'utilisateur qui clique.
        this.setZoom(newZoom, true);
      });
      
      const slider = zoomBar.querySelector('.retouche-zoom-slider');
      if (slider) {
        this._attachCustomSlider(slider, (value) => {
          // On passe isManual = true : c'est l'utilisateur qui
          // manipule le slider, donc on quitte le mode "fit".
          // Sans ça, le ResizeObserver ramène le zoom à la taille
          // de base dès que l'image change de dimensions.
          this.setZoom(value / 100, true);
        });
      }
    }
    
    // Met à jour le zoom si le stage change de taille (resize fenêtre)
    this._resizeObserver = new ResizeObserver(() => {
      this._updateImageZoom();
    });
    this._resizeObserver.observe(this.stageEl);
    
     // Re-render le guide quand on scrolle (utile si l'image bouge
    // mais que le guide reste accroché au contenu scrollable de
    // manière différente).
    if (this.stageEl) {
      this.stageEl.addEventListener('scroll', () => {
        if (this._activeGuide && this._guideOverlay && this._guideScrollRaf == null) {
          this._guideScrollRaf = requestAnimationFrame(() => {
            this._guideScrollRaf = null;
            if (this._activeGuide && this._guideOverlay) {
              this._renderGuideOverlay(this._activeGuide);
            }
          });
        }
      }, { passive: true });
    }

    // Drag pour déplacer la vue en mode main.
    // On utilise `mousedown` sur le stage (capture pour prendre
    // le dessus sur les autres handlers éventuels).
    this.stageEl.addEventListener('mousedown', (e) => {
      if (!this._panMode) return;
      // On ignore les clics sur l'overlay de chargement ou sur
      // le bouton toggle du guide.
      if (e.target.closest('.retouche-stage-loading')) return;
      if (e.target.closest('.retouche-guide-toggle')) return;
      this._startPanDrag(e);
    });
  },

  // ----------------------------------------------------------
  // Layout
  // ----------------------------------------------------------
   renderLayout() {
    this.container.innerHTML = `
      <div class="retouche-root">
        <!-- Input fichier caché (utilisé par le bouton "Du disque") -->
        <input type="file" id="retouche-file" accept="image/*" hidden>

        <!-- Bandeau supérieur : Import | Zoom | Export -->
        <div class="retouche-header">
          <div class="retouche-header-left">
            <span class="retouche-header-label">IMPORTER</span>
            <button class="retouche-header-btn" data-action="open-file">
              <img src="assets/file-directory-open.svg" alt="" class="retouche-tool-icon">
              Du disque
            </button>
            <button class="retouche-header-btn" data-action="open-library">
              <img src="assets/icon-bibliotheque.svg" alt="" class="retouche-tool-icon">
              De l'album
            </button>
          </div>
          
          <div class="retouche-header-center">
            <div class="retouche-zoom-bar">
              <button data-retouche-zoom="out" title="Zoom arrière">−</button>
              <div class="custom-slider retouche-zoom-slider" data-min="10" data-max="400" data-value="100" title="Zoom">
                <div class="custom-slider-track">
                  <div class="custom-slider-fill"></div>
                </div>
                <div class="custom-slider-thumb"></div>
              </div>
              <button data-retouche-zoom="in" title="Zoom avant">+</button>
              <span class="retouche-zoom-label">100 %</span>
              <button data-retouche-zoom="reset" title="Zoom 100 %">⟲</button>
              <button data-retouche-zoom="fit" title="Ajuster à la fenêtre" class="retouche-zoom-fit">
                <span class="retouche-zoom-fit-icon">⤢</span>
                <span class="retouche-zoom-fit-label">Ajuster</span>
              </button>
              <div class="retouche-zoom-sep"></div>
              <button data-retouche-zoom="pan" class="retouche-pan-btn" title="Outil main (déplacer dans l'image zoomée)">
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" style="display:block;">
                  <path d="M18 11V6a2 2 0 0 0-4 0v5"/>
                  <path d="M14 10V4a2 2 0 0 0-4 0v6"/>
                  <path d="M10 10.5V6a2 2 0 0 0-4 0v8"/>
                  <path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15"/>
                </svg>
              </button>
            </div>
          </div>
          
          <div class="retouche-header-right"></div>
        </div>

        <div class="retouche-body">
          <!-- COLONNE GAUCHE : Outils et Réglages -->
          <div class="retouche-sidebar retouche-col-left">
            <div class="retouche-tool-section">
              <h3>Outils IA</h3>
              <button class="retouche-tool" data-tool="remove-bg" disabled>
                ✂️ Détourer
              </button>
              <div class="retouche-progress" hidden>
                <div class="retouche-progress-bar">
                  <div class="retouche-progress-fill"></div>
                </div>
                <div class="retouche-progress-label">—</div>
              </div>
            </div>
            <div class="retouche-tool-section">
              <h3>Retouche</h3>
              <button class="retouche-tool" data-tool="crop-rect" disabled>
                ⬚ Recadrer (rectangle)
              </button>
              <button class="retouche-tool" data-tool="crop-poly" disabled>
                ✂️ Découper
              </button>
              <button class="retouche-tool" data-tool="cartoon" disabled>
                🎨 Effet cartoon
              </button>
            </div>
            
            <!-- Options de l'outil de découpe/recadrage (affichées
                 uniquement quand un crop est en cours) -->
            <div class="retouche-crop-options-container" hidden>
            </div>

            <div class="retouche-tool-section">
            </div>
            <div class="retouche-tool-section">
              <h3>Dessin</h3>
              <button class="retouche-tool" data-tool="eraser" disabled>
                🧽 Gomme
              </button>
              <div class="retouche-eraser-options" hidden>
                <div class="retouche-slider-row">
                  <label>Forme</label>
                  <select class="retouche-eraser-shape" style="flex:1;">
                    <option value="circle">Ronde</option>
                    <option value="square">Carrée</option>
                  </select>
                </div>
                <div class="retouche-slider-row">
                  <label>Taille</label>
                  <input type="range" class="retouche-eraser-size" min="1" max="300" step="1" value="30" style="flex:1;">
                  <span class="retouche-slider-value eraser-size-val">30</span>
                </div>
                <div class="retouche-slider-row eraser-hardness-row">
                  <label title="Bord de la gomme : net (100) ou progressif (0)">Dureté</label>
                  <input type="range" class="retouche-eraser-hardness" min="0" max="100" step="1" value="100" style="flex:1;">
                  <span class="retouche-slider-value eraser-hardness-val">100</span>
                </div>
                <p style="font-size:11px; color:var(--fg-inactive); margin-top:8px; font-style:italic;">
                  Astuce : Ctrl+Z annule le dernier trait. Re-cliquez sur Gomme pour valider.
                </p>
              </div>
            </div>
            <div class="retouche-tool-section">
              <h3>Réglages</h3>
              <div class="retouche-slider-row">
                <label>Luminosité</label>
                <input type="range" class="retouche-slider" data-filter="brightness" min="0" max="200" step="1" value="100" disabled>
                <span class="retouche-slider-value" data-value-for="brightness">100</span>
                <button class="retouche-slider-reset" data-reset-slider="brightness" title="Réinitialiser la luminosité" disabled>↺</button>
              </div>
              <div class="retouche-slider-row">
                <label>Contraste</label>
                <input type="range" class="retouche-slider" data-filter="contrast" min="0" max="200" step="1" value="100" disabled>
                <span class="retouche-slider-value" data-value-for="contrast">100</span>
                <button class="retouche-slider-reset" data-reset-slider="contrast" title="Réinitialiser le contraste" disabled>↺</button>
              </div>
              <div class="retouche-slider-row">
                <label>Saturation</label>
                <input type="range" class="retouche-slider" data-filter="saturate" min="0" max="200" step="1" value="100" disabled>
                <span class="retouche-slider-value" data-value-for="saturate">100</span>
                <button class="retouche-slider-reset" data-reset-slider="saturate" title="Réinitialiser la saturation" disabled>↺</button>
              </div>
              <div class="retouche-slider-row">
                <label>Teinte</label>
                <input type="range" class="retouche-slider" data-filter="hue-rotate" min="-180" max="180" step="1" value="0" disabled>
                <span class="retouche-slider-value" data-value-for="hue-rotate">0</span>
                <button class="retouche-slider-reset" data-reset-slider="hue-rotate" title="Réinitialiser la teinte" disabled>↺</button>
              </div>
            </div>
          </div>

          <!-- COLONNE CENTRE : Onglets + Image -->
          <div class="retouche-center-col">
            <div class="retouche-tabs"></div>
            <div class="retouche-stage">
              <div class="retouche-image-container">
                <div class="retouche-stage-empty">
                  Aucune image ouverte.<br>
                  Cliquez sur « Ouvrir une image » pour commencer.
                </div>
                <img class="retouche-image" hidden>
                <div class="retouche-stage-loading" hidden>
                  <div class="retouche-spinner"></div>
                  <span class="retouche-stage-loading-text">Traitement en cours…</span>
                </div>
              </div>
            </div>
          </div>

          <!-- COLONNE DROITE : Historique et Informations -->
          <div class="retouche-sidebar retouche-col-right">
            <div class="retouche-tool-section">
              <h3>Historique</h3>
              <button class="retouche-tool" data-action="undo" disabled>
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0;">
                  <path d="M3 7v6h6"/>
                  <path d="M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13"/>
                </svg>
                Annuler
              </button>
              <button class="retouche-tool" data-action="redo" disabled>
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0;">
                  <path d="M21 7v6h-6"/>
                  <path d="M3 17a9 9 0 0 1 9-9 9 9 0 0 1 6 2.3L21 13"/>
                </svg>
                Rétablir
              </button>
              <button class="retouche-tool" data-action="reset" disabled>
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0;">
                  <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/>
                  <path d="M3 3v5h5"/>
                </svg>
                Réinitialiser
              </button>
            </div>

            <!-- Section Informations sur l'image (masquée par défaut) -->
            <div class="retouche-tool-section retouche-info-section" hidden>
              <h3>Informations</h3>
              <div class="retouche-info-list">
                <span class="retouche-info-name value">—</span>
                <span class="retouche-info-size value">—</span>
                <span class="retouche-info-dims value">—</span>
              </div>
            </div>
          </div>
        </div>

        <div class="retouche-status" hidden></div>
      </div>
    `;

    this.stageEl = this.container.querySelector('.retouche-stage');
    this.videoEl = this.container.querySelector('.retouche-image');
    // Conteneur direct de l'image : c'est lui qui a la taille exacte
    // de l'image (zoom inclus) et qui se déplace avec le scroll du
    // stage. Les overlays de crop doivent y être attachés pour que
    // leurs coordonnées restent relatives à l'image (plus de
    // décalage quand on zoome ou qu'on scrolle).
    this.imageContainerEl = this.container.querySelector('.retouche-image-container');
    this.controlsEl = this.container.querySelector('.retouche-col-left');
    this.statusEl = this.container.querySelector('.retouche-status');
    this.infoEl = this.container.querySelector('.retouche-info-section');
    this.infoNameEl = this.container.querySelector('.retouche-info-name');
    this.infoSizeEl = this.container.querySelector('.retouche-info-size');
    this.infoDimsEl = this.container.querySelector('.retouche-info-dims');
  },

  // ----------------------------------------------------------
  // Bascule vers un onglet existant
  // ----------------------------------------------------------
  _switchToTab(tabId) {
    if (tabId === this._activeTabId) return;
    if (this._busy || this.isProcessing) {
      this.showStatus('Traitement en cours, patientez…', 2000);
      return;
    }
    if (this._cropActive) {
      this.showStatus('Terminez ou annulez le recadrage en cours.', 2500);
      return;
    }
    if (this._eraserActive) {
      this.showStatus('Terminez ou annulez la gomme en cours.', 2500);
      return;
    }
    this._activateTab(tabId);
  },

  // ----------------------------------------------------------
  // Active un onglet : sauvegarde l'état courant, charge le nouveau
  // ----------------------------------------------------------
  _activateTab(tabId) {
    const tab = this._tabs.find(t => t.id === tabId);
    if (!tab) return;

    // 1. Sauvegarde l'état UI de l'onglet qu'on quitte (filtres réglés + zoom)
    if (this._activeTabId) {
      const prev = this._tabs.find(t => t.id === this._activeTabId);
      if (prev) {
        this._saveFilterValuesTo(prev);
        prev._zoom = this.zoom; // mémorise le zoom courant
      }
    }

    // 2. Nettoie les éléments transitoires (crop, guide visuel)
    this._cleanupTransient();
    this._removeGuideElements();

    // 3. Bascule active
    this._activeTabId = tabId;

    // 4. Applique l'état de l'onglet à l'UI
    this._applyTabToUI(tab);

    // 5. Re-rend la barre d'onglets (pour surligner le bon)
    this._renderTabBar();

    // 6. Restaure le guide s'il y en a un
    if (tab._activeGuide) {
      requestAnimationFrame(() => {
        if (this._activeTabId !== tabId) return;
        this._renderGuideOverlay(tab._activeGuide);
        this._updateGuideToggleButton();
      });
    } else {
      this._updateGuideToggleButton();
    }

    // 7. Re-fit à la taille actuelle si le mode est "fit" (sinon on
    // laisse le zoom manuel s'appliquer).
    requestAnimationFrame(() => {
      if (this._activeTabId === tabId && tab._zoomMode === 'fit') {
        this.fitToWindow();
      }
    });
  },

  // ----------------------------------------------------------
  // Applique l'état d'un onglet à l'UI (image, infos, filtres, boutons)
  // ----------------------------------------------------------
  _applyTabToUI(tab) {
    // Image
    this.videoEl.onload = () => {
      const w = this.videoEl.naturalWidth;
      const h = this.videoEl.naturalHeight;
      this.infoNameEl.textContent = tab._originalName || tab.name;
      if (tab._originalBlob) {
        this.infoSizeEl.textContent = this._formatSize(tab._originalBlob.size);
      }
      this.infoDimsEl.textContent = `${w} × ${h} px`;
      this.infoEl.hidden = false;

      // On attend que le stage ait des dimensions réelles avant
      // de calculer le fit. _computeMinZoom() retourne 1 (par
      // sécurité) si le stage est caché (clientWidth = 0), ce qui
      // fige l'image à 100% au lieu de la fit.
      this._fitAfterLayout(tab);
    };
    // Si l'image est déjà chargée dans le DOM (même src), le
    // navigateur ne redéclenche pas `onload`. On force le fit
    // et l'affichage tout de suite.
    if (this.videoEl.src === tab.imageSource && this.videoEl.complete) {
      this._fitAfterLayout(tab);
    }

    this.videoEl.src = tab.imageSource;
    this.videoEl.hidden = false;
    this.videoEl.style.display = 'block';

    // Filet de sécurité : l'animation de bascule d'espace dure
    // 400 ms. Le fit calculé pendant l'animation peut être faux
    // (stage pas encore à sa taille finale). On attend la fin de
    // l'animation (500 ms) puis on force le fit.
    setTimeout(() => {
      if (!this._activeTab || this._activeTab.id !== tab.id) return;
      if (!this.videoEl.naturalWidth) return;

      // Stage pas encore prêt (transition d'espace en cours) :
      // on retente une fois 300 ms plus tard.
      if (this.stageEl.clientWidth === 0) {
        setTimeout(() => {
          if (!this._activeTab || this._activeTab.id !== tab.id) return;
          if (this.stageEl.clientWidth === 0) return;
          if (this._activeTab._zoomMode === 'fit') {
            this._minZoom = this._computeMinZoom();
            this.setZoom(this._minZoom);
          }
        }, 300);
        return;
      }

      // Stage prêt : on force le fit, mais UNIQUEMENT si
      // l'utilisateur n'a pas zoomé manuellement entre-temps.
      // Sans cette vérification, un zoom manuel rapide serait
      // écrasé 500 ms après le chargement.
      if (this._activeTab._zoomMode === 'fit') {
        this._minZoom = this._computeMinZoom();
        this.setZoom(this._minZoom);
      }
    }, 500);

    const emptyEl = this.container.querySelector('.retouche-stage-empty');
    if (emptyEl) emptyEl.hidden = true;

    // Active les outils
    this.container.querySelector('[data-tool="remove-bg"]').disabled = false;
    this.container.querySelector('[data-tool="crop-rect"]').disabled = false;
    this.container.querySelector('[data-tool="crop-poly"]').disabled = false;
    this.container.querySelector('[data-tool="cartoon"]').disabled = false;
    const eraserBtn = this.container.querySelector('[data-tool="eraser"]');
    if (eraserBtn) eraserBtn.disabled = false;
    this.container.querySelectorAll('.retouche-slider').forEach(s => s.disabled = false);
    this.container.querySelectorAll('.retouche-slider-reset').forEach(b => b.disabled = false);

    // Restaure les valeurs de filtres sauvegardées pour cet onglet
    const fv = tab.filterValues || {};
    this.container.querySelectorAll('.retouche-slider').forEach(slider => {
      const f = slider.dataset.filter;
      const val = fv[f] ?? (f === 'hue-rotate' ? 0 : 100);
      slider.value = val;
      const lbl = this.container.querySelector(`[data-value-for="${f}"]`);
      if (lbl) lbl.textContent = val;
    });
    this._updatePreviewFilters();

    this._updateHistoryButtons();
  },

  // ----------------------------------------------------------
  // Sauvegarde les valeurs de filtres dans un onglet (avant de le quitter)
  // ----------------------------------------------------------
  _saveFilterValuesTo(tab) {
    const fv = {};
    this.container.querySelectorAll('.retouche-slider').forEach(slider => {
      fv[slider.dataset.filter] = +slider.value;
    });
    tab.filterValues = fv;
  },

  // ----------------------------------------------------------
  // Ferme un onglet.
  // - Si l'onglet a des modifications (_history ou _dirty), on
  //   lance d'abord _autoSaveTab AVANT de révoquer l'URL blob.
  //   Sinon, le fetch du blob dans _bakeFiltersForTab échouerait
  //   (l'URL serait déjà révoquée) et la sauvegarde serait perdue.
  // - skipSave=true est utilisé par render() pour les onglets
  //   orphelins (asset supprimé de l'album) : dans ce cas, on ne
  //   sauvegarde pas, sinon on recréerait une copie d'un asset
  //   qui vient d'être supprimé par l'utilisateur.
  // ----------------------------------------------------------
  async _closeTab(tabId, { skipSave = false } = {}) {
    const idx = this._tabs.findIndex(t => t.id === tabId);
    if (idx === -1) return;

    const tab = this._tabs[idx];
    const isDirty = (tab._history || []).length > 0 || tab._dirty === true;

    // 1. Auto-save AVANT tout le reste (si dirty et pas orphelin).
    if (isDirty && !skipSave) {
      try {
        const r = await this._autoSaveTab(tab);
        if (r) {
          const propSuffix = r.propagated > 0
            ? `, ${r.propagated} case${r.propagated > 1 ? 's' : ''} mise${r.propagated > 1 ? 's' : ''} à jour`
            : '';
          this._showGlobalToast(`✓ Image sauvegardée : « ${r.name} »${propSuffix}`);
        }
      } catch (err) {
        console.error('[retouche] erreur autosave fermeture onglet', err);
        // On continue la fermeture même si la sauvegarde a échoué,
        // sinon l'onglet resterait bloqué en mémoire.
      }
    }

    // 2. Récupère les URLs à révoquer.
    // (À ce stade, l'auto-save a fini ses fetch, donc on peut
    // révoquer sans risque de casser un blob en cours de lecture.)
    const urlsToRevoke = [];
    if (tab.imageSource && tab.imageSource.startsWith('blob:')) {
      urlsToRevoke.push(tab.imageSource);
    }

    // 3. Retire de la liste.
    this._tabs.splice(idx, 1);

    // 4. Si on ferme l'onglet actif, on bascule sur un autre.
    if (this._activeTabId === tabId) {
      this._activeTabId = null;
      this._cleanupTransient();
      this._removeGuideElements();

      if (this._tabs.length === 0) {
        this._showEmptyState();
      } else {
        const nextIdx = Math.min(idx, this._tabs.length - 1);
        this._activateTab(this._tabs[nextIdx].id);
      }
    }

    // 5. Révocation des blob URLs (après un tick pour laisser le
    // navigateur relâcher le dernier <img> qui pourrait encore
    // référencer l'URL pendant la transition d'onglet).
    setTimeout(() => urlsToRevoke.forEach(u => URL.revokeObjectURL(u)), 100);

    // 6. Redessine la barre d'onglets.
    this._renderTabBar();
  },

  // ----------------------------------------------------------
  // Affiche l'état "aucune image ouverte"
  // ----------------------------------------------------------
  _showEmptyState() {
    this.videoEl.hidden = true;
    this.videoEl.removeAttribute('src');
    const emptyEl = this.container.querySelector('.retouche-stage-empty');
    if (emptyEl) emptyEl.hidden = false;
    this.infoEl.hidden = true;

    // Désactive tous les outils
    this.container.querySelector('[data-tool="remove-bg"]').disabled = true;
    this.container.querySelector('[data-tool="crop-rect"]').disabled = true;
    this.container.querySelector('[data-tool="crop-poly"]').disabled = true;
    this.container.querySelector('[data-tool="cartoon"]').disabled = true;
    const eraserBtnEmpty = this.container.querySelector('[data-tool="eraser"]');
    if (eraserBtnEmpty) eraserBtnEmpty.disabled = true;
    this.container.querySelectorAll('.retouche-slider').forEach(s => s.disabled = true);
    this.container.querySelectorAll('.retouche-slider-reset').forEach(b => b.disabled = true);
    this.container.querySelector('[data-action="undo"]').disabled = true;
    this.container.querySelector('[data-action="redo"]').disabled = true;
    this.container.querySelector('[data-action="reset"]').disabled = true;
  },

  // ----------------------------------------------------------
  // Nettoie les opérations transitoires (crop en cours…)
  // ----------------------------------------------------------
  _cleanupTransient() {
    // Si un crop est en cours, on le laisse se nettoyer proprement
    // via son cancel (retire l'overlay, les listeners window,
    // remet _cropActive à false).
    if (this._cropActive && typeof this._cropCancel === 'function') {
      try { this._cropCancel(); }
      catch (err) { console.error('[retouche] erreur cancel crop dans _cleanupTransient', err); }
    }
    // Sécurité : retire tout overlay restant.
    document.querySelectorAll('.retouche-crop-overlay').forEach(el => el.remove());
    this._cropActive = false;
    this._cropRefresh = null;
    this._cropCancel = null;

    // Si une gomme est en cours, on l'abandonne (sans appliquer).
    // Cas : changement d'onglet, changement d'image, sortie de
    // l'espace…
    if (this._eraserActive) {
      this._cleanupEraser();
    }
  },

  // ----------------------------------------------------------
  // (Re)dessine la barre d'onglets
  // ----------------------------------------------------------
  _renderTabBar() {
    const tabBar = this.container.querySelector('.retouche-tabs');
    if (!tabBar) return;

    if (this._tabs.length === 0) {
      tabBar.style.display = 'none';
      tabBar.innerHTML = '';
      return;
    }

    tabBar.style.display = 'flex';

    const escapeHtmlLocal = (s) => {
      const d = document.createElement('div');
      d.textContent = String(s);
      return d.innerHTML;
    };

    tabBar.innerHTML = this._tabs.map(t => `
      <div class="retouche-tab${t.id === this._activeTabId ? ' active' : ''}" data-tab-id="${t.id}" title="${escapeHtmlLocal(t.name)}">
        <img class="retouche-tab-thumb" src="${t.imageSource}" alt="" draggable="false">
        <span class="retouche-tab-name">${escapeHtmlLocal(t.name)}</span>
        <button class="retouche-tab-close" data-tab-id="${t.id}" title="Fermer cet onglet">✕</button>
      </div>
    `).join('');

    tabBar.querySelectorAll('.retouche-tab').forEach(el => {
      const tabId = el.dataset.tabId;
      el.addEventListener('click', (e) => {
        if (e.target.closest('.retouche-tab-close')) return;
        this._switchToTab(tabId);
      });
    });

    tabBar.querySelectorAll('.retouche-tab-close').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        this._closeTab(btn.dataset.tabId);
      });
    });
  },


  // ----------------------------------------------------------
  // Événements
  // ----------------------------------------------------------
  attachEvents() {
    // Boutons barre du haut
    this.container.querySelector('[data-action="open-file"]').addEventListener('click', () => {
      this.container.querySelector('#retouche-file').click();
    });

    this.container.querySelector('#retouche-file').addEventListener('change', (e) => {
      const file = e.target.files[0];
      e.target.value = '';
      if (file) this.loadFile(file);
    });

    // Bouton "Depuis la Bibliothèque"
    this.container.querySelector('[data-action="open-library"]').addEventListener('click', () => {
      this.openLibraryModal();
    });

    // Bouton "Détourer"
    this.container.querySelector('[data-tool="remove-bg"]').addEventListener('click', () => {
      this.runBackgroundRemoval();
    });
    // Bouton "Recadrer (rectangle)"
    this.container.querySelector('[data-tool="crop-rect"]').addEventListener('click', () => {
      this.startCropRect();
    });
    // Bouton "Recadrer (polygone)"
    this.container.querySelector('[data-tool="crop-poly"]').addEventListener('click', () => {
      this.startCropPolygon();
    });
    // Bouton "Effet cartoon"
    this.container.querySelector('[data-tool="cartoon"]').addEventListener('click', () => {
      this.openToonModal();
    });
    // Bouton "Gomme"
    this.container.querySelector('[data-tool="eraser"]').addEventListener('click', () => {
      this.startEraser();
    });
    // Options de la gomme
    const eraserShape = this.container.querySelector('.retouche-eraser-shape');
    const hardnessRow = this.container.querySelector('.eraser-hardness-row');
    if (eraserShape) {
      eraserShape.addEventListener('change', () => {
        this._eraserBrushShape = eraserShape.value;
        // La dureté ne s'applique qu'à la forme ronde. On masque
        // le réglage si la forme carrée est choisie.
        if (hardnessRow) hardnessRow.style.display = (eraserShape.value === 'square') ? 'none' : '';
        this._updateEraserCursorVisual(); // maj visuelle
      });
    }

    const eraserSize = this.container.querySelector('.retouche-eraser-size');
    if (eraserSize) {
      const eraserSizeVal = this.container.querySelector('.eraser-size-val');
      eraserSize.addEventListener('input', () => {
        this._eraserBrushSize = +eraserSize.value;
        if (eraserSizeVal) eraserSizeVal.textContent = eraserSize.value;
        this._updateEraserCursorVisual(); // maj visuelle
      });
    }

    const eraserHardness = this.container.querySelector('.retouche-eraser-hardness');
    if (eraserHardness) {
      const eraserHardnessVal = this.container.querySelector('.eraser-hardness-val');
      eraserHardness.addEventListener('input', () => {
        this._eraserBrushHardness = +eraserHardness.value;
        if (eraserHardnessVal) eraserHardnessVal.textContent = eraserHardness.value;
      });
    }
    // Les boutons Appliquer / Annuler ont été retirés. Le bouton
    // "Gomme" agit comme un toggle (actif = gomme, inactif = valide).
    // Sliders de réglages
    this.container.querySelectorAll('.retouche-slider').forEach(slider => {
      slider.addEventListener('input', () => {
        this._updatePreviewFilters();

        // Met à jour filterValues + flag _dirty sur l'onglet actif.
        // Sans ça, si l'utilisateur bouge un slider puis quitte
        // l'espace sans changer d'onglet, _autoSaveAllDirtyTabs
        // voit _history vide ET filterValues pas à jour → ignore
        // la modification. Avec ce flag, l'auto-save se déclenche
        // même sans changement de pixels.
        if (this._activeTab) {
          this._activeTab.filterValues = this._activeTab.filterValues || {};
          this._activeTab.filterValues[slider.dataset.filter] = +slider.value;
          this._activeTab._dirty = true;
        }
      });
    });
    // Boutons ↺ individuels par slider
    this.container.querySelectorAll('.retouche-slider-reset').forEach(btn => {
      btn.addEventListener('click', () => {
        const filterName = btn.dataset.resetSlider;
        const slider = this.container.querySelector(`.retouche-slider[data-filter="${filterName}"]`);
        if (!slider) return;
        const neutral = filterName === 'hue-rotate' ? 0 : 100;
        slider.value = neutral;
        const lbl = this.container.querySelector(`[data-value-for="${filterName}"]`);
        if (lbl) lbl.textContent = neutral;
        this._updatePreviewFilters();
      });
    });

    // Boutons historique
    this.container.querySelector('[data-action="undo"]').addEventListener('click', () => {
      this.undo();
    });
    this.container.querySelector('[data-action="redo"]').addEventListener('click', () => {
      this.redo();
    });
    this.container.querySelector('[data-action="reset"]').addEventListener('click', () => {
      this.resetToOriginal();
    });
  },

  // ----------------------------------------------------------
  // Chargement d'un fichier local
  // ----------------------------------------------------------
  loadFile(file, assetId = null, origin = null) {
    if (!file.type.startsWith('image/')) return;

    // Récupère un éventuel guide en attente (venant de Comp/Planche) et le consomme
    const pendingGuide = this._pendingGuide || null;
    this._pendingGuide = null;

    // Déjà ouvert ? On bascule sur l'onglet existant
    const existing = this._tabs.find(t => {
      if (assetId) return t._currentAssetId === assetId;
      return t._originalSize === file.size &&
             t._originalName === file.name &&
             t._originalLastModified === file.lastModified;
    });
    if (existing) {
      if (pendingGuide) existing._activeGuide = pendingGuide;
      // On force le fit à chaque ouverture externe (depuis Comp,
      // Planche, ou Album). Sans ça, l'onglet existant garde son
      // ancien zoom mémorisé (par exemple 200% si l'utilisateur
      // avait zoomé précédemment), et l'image apparaît à la même
      // échelle perçue que dans Comp.
      existing._zoomMode = 'fit';
      existing._zoom = null;
      this._activateTab(existing.id);
      return;
    }

    // Limite atteinte ?
    if (this._tabs.length >= this._maxTabs) {
      this.showStatus(`Maximum ${this._maxTabs} onglets. Fermez-en un (✕) pour en ouvrir un nouveau.`, 4000);
      return;
    }

    // Si l'image vient du disque (pas d'assetId), on crée un
    // asset dans la bibliothèque pour qu'elle y soit disponible.
    if (!assetId) {
      const src = URL.createObjectURL(file);
      const newAssetId = crypto.randomUUID();
      const newAsset = {
        id: newAssetId,
        name: file.name.replace(/\.[^.]+$/, ''),
        boxId: null,
        tags: [],
        src,
        currentSrc: src,
        variantOf: null,
        variants: [],
        usageCount: 0,
        source: 'retouche-import',
        created: Date.now(),
        modified: Date.now()
      };
      this.store.update(s => {
        const auto = s.boxes?.find(b => b.type === 'auto');
        if (auto) newAsset.boxId = auto.id;
        s.assets.push(newAsset);
      });
      assetId = newAssetId;
    }

    // Crée un nouvel onglet
    const tab = {
      id: crypto.randomUUID(),
      name: assetId
        ? (this.store.getAsset(assetId)?.name || file.name)
        : file.name.replace(/\.[^.]+$/, ''),
      imageSource: URL.createObjectURL(file),
      imageName: file.name.replace(/\.[^.]+$/, ''),
      resultBlob: null,
      _originalBlob: file,
      _originalName: file.name,
      _originalSize: file.size,
      _originalLastModified: file.lastModified || 0,
      _currentAssetId: assetId,
      _history: [],
      _redo: [],  // pile des états annulés, pour pouvoir les rétablir
      _activeGuide: pendingGuide,
      // Origine : si l'image a été ouverte depuis Comp ou Planche,
      // on garde { caseId, objectId } pour pouvoir mettre à jour
      // cet objet quand on sauvegarde l'image retouchée.
      _originCaseId: origin ? origin.caseId : null,
      _originObjectId: origin ? origin.objectId : null,
      _zoom: null, // null = pas encore calculé (sera fit à l'ouverture)
      _zoomMode: 'fit', // 'fit' (par défaut) ou 'manual' (si l'utilisateur zoome)
      filterValues: { brightness: 100, contrast: 100, saturate: 100, 'hue-rotate': 0 }
    };

    this._tabs.push(tab);
    this._activeTabId = tab.id;

    this._renderTabBar();
    this._applyTabToUI(tab);

    // Affiche le guide en attente une fois que l'image est posée dans le DOM
    if (tab._activeGuide) {
      requestAnimationFrame(() => this._showGuide(tab._activeGuide));
    }

    // Filet de sécurité : on attend que le stage ET l'image soient
    // prêts avant de forcer un fit. Une fois fait, on considère
    // que c'est bon (le 500 ms de _applyTabToUI couvre les cas
    // résiduels liés à l'animation de bascule).
    let attempts = 0;
    const ensureFit = () => {
      if (this._activeTabId !== tab.id) return;
      const stageReady = this.stageEl.clientWidth > 0;
      const imgReady = this.videoEl.naturalWidth > 0;
      if (stageReady && imgReady) {
        if (this._activeTab && this._activeTab._zoomMode === 'fit') {
          // Force le fit (le zoom courant peut être faux si un fit
          // a été tenté pendant l'animation).
          this._minZoom = this._computeMinZoom();
          this.setZoom(this._minZoom);
        }
        return;
      }
      if (attempts < 40) { // 4 secondes max
        attempts++;
        setTimeout(ensureFit, 100);
      }
    };
    ensureFit();
  },
  
  // ----------------------------------------------------------
  // Zoom de l'image
  // ----------------------------------------------------------
  setZoom(z, isManual = false) {
    // La limite basse (_minZoom) est calculée dynamiquement selon
    // que l'image tient déjà dans la fenêtre ou non.
    const min = this._minZoom || 1;
    this.zoom = Math.max(min, Math.min(4, z));

    // Si l'utilisateur est à l'origine du zoom, on quitte le mode "fit".
    if (isManual && this._activeTab) {
      this._activeTab._zoomMode = 'manual';
    }
    const pct = Math.round(this.zoom * 100);
    
    // Met à jour le label
    const label = this.container.querySelector('.retouche-zoom-label');
    if (label) label.textContent = pct + ' %';
    
    // Synchronise le slider custom
    const slider = this.container.querySelector('.retouche-zoom-slider');
    if (slider && typeof slider.setSliderValue === 'function') {
      slider.setSliderValue(pct);
    }
    
    this._applyZoomDimensions();

    // Si un crop est en cours, on notifie l'overlay pour qu'il
    // re-scale ses points.
    if (typeof this._cropRefresh === 'function') {
      this._cropRefresh();
    }

    // Si un guide est affiché, on le recalcule pour qu'il suive
    // le zoom. Sans ça, le guide reste figé à sa position
    // d'origine, et se décale dès qu'on zoome ou qu'on scrolle.
    if (this._activeGuide && this._guideOverlay) {
      this._renderGuideOverlay(this._activeGuide);
    }

    // Mémorise le zoom courant dans l'onglet actif.
    if (this._activeTab) {
      this._activeTab._zoom = this.zoom;
    }
  },

  fitToWindow() {
    this._minZoom = this._computeMinZoom();
    this.setZoom(this._minZoom);
  },

  // ----------------------------------------------------------
  // Attend activement que le stage ait des dimensions réelles
  // (clientWidth > 0) avant de calculer le fit. Utilise
  // requestAnimationFrame en boucle (plus fiable que setTimeout
  // pour attendre la fin du layout).
  //
  // Retry max ~30 frames (≈ 500ms) pour ne pas boucler
  // indéfiniment si le stage reste caché (ex : onglet inactif).
  // ----------------------------------------------------------
  _fitAfterLayout(tab, attempt = 0) {
    if (!this.stageEl || !this.videoEl) return;

    const stageW = this.stageEl.clientWidth;
    const stageH = this.stageEl.clientHeight;
    const natW = this.videoEl.naturalWidth;

    // On attend que le conteneur ait une taille ET que l'image
    // soit chargée. Sans natW > 0, _computeMinZoom renverrait 1
    // (par sécurité) et on appliquerait un mauvais fit.
    if (stageW > 0 && stageH > 0 && natW > 0) {
      this._minZoom = this._computeMinZoom();

      if (tab._zoom != null && tab._zoom !== this._minZoom) {
        this.zoom = Math.max(this._minZoom, Math.min(4, tab._zoom));
      } else {
        this.zoom = this._minZoom;
        tab._zoom = this.zoom;
      }

      this.setZoom(this.zoom);

      const slider = this.container.querySelector('.retouche-zoom-slider');
      if (slider) {
        slider.dataset.min = Math.round(this._minZoom * 100);
      }

      // Re-render le guide après le fit : c'est souvent à ce
      // moment que la taille de l'image change, donc le guide
      // doit se re-calibrer pour suivre.
      if (this._activeGuide && this._guideOverlay) {
        requestAnimationFrame(() => {
          if (this._activeGuide && this._guideOverlay) {
            this._renderGuideOverlay(this._activeGuide);
          }
        });
      }
      return;
    }

    // Pas encore prêt : retry au prochain frame (jusqu'à 100 frames
    // soit environ 1,6 seconde, pour couvrir les transitions d'espace).
    if (attempt < 100) {
      requestAnimationFrame(() => this._fitAfterLayout(tab, attempt + 1));
    }
  },

  // ----------------------------------------------------------
  // Calcule le zoom minimum autorisé.
  // - Si l'image tient déjà dans le stage : 1 (100 %).
  // - Sinon : le ratio qui la fait tenir (fit).
  // ----------------------------------------------------------
  _computeMinZoom() {
    if (!this.videoEl || !this.videoEl.naturalWidth) return 1;
    
    const style = getComputedStyle(this.stageEl);
    const padX = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
    const padY = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
    const availW = this.stageEl.clientWidth - padX;
    const availH = this.stageEl.clientHeight - padY;
    
    if (availW <= 0 || availH <= 0) return 1;
    
    const fitRatio = Math.min(
      availW / this.videoEl.naturalWidth,
      availH / this.videoEl.naturalHeight
    );
    
    // On autorise le fit à dépasser 100% (taille native) pour que
    // l'image remplisse l'espace disponible. Sans ça, une image
    // de 300x300 resterait à 300x300 dans une fenêtre de 1200x800.
    // On plafonne à 4 (400%) pour rester cohérent avec le zoom
    // maximal autorisé par le slider. L'utilisateur peut toujours
    // dézoomer manuellement s'il préfère voir l'image à sa taille
    // réelle.
    return Math.min(4, fitRatio);
  },

  // ----------------------------------------------------------
  // Recalcule le zoom min (ex : après un resize de fenêtre)
  // et met à jour les bornes du slider.
  // ----------------------------------------------------------
  _updateImageZoom() {
    if (!this.videoEl || !this.videoEl.naturalWidth) return;

    // Debounce : pendant l'animation de bascule, la taille du
    // stage oscille. On attend 100 ms de stabilité avant de
    // recalculer (sinon on applique plusieurs fits successifs
    // avec des valeurs transitoires).
    if (this._updateZoomTimer) clearTimeout(this._updateZoomTimer);
    this._updateZoomTimer = setTimeout(() => {
      this._updateZoomTimer = null;
      this._applyImageZoomUpdate();
    }, 100);
  },

  _applyImageZoomUpdate() {
    if (!this.videoEl || !this.videoEl.naturalWidth) return;

    const newMin = this._computeMinZoom();

    // Guard : si le minimum n'a pas changé (à epsilon près), pas
    // besoin de tout re-calculer.
    if (Math.abs(newMin - this._minZoom) < 0.001) return;

    this._minZoom = newMin;

    const slider = this.container.querySelector('.retouche-zoom-slider');
    if (slider) {
      slider.dataset.min = Math.round(this._minZoom * 100);
      if (+slider.dataset.value < +slider.dataset.min) {
        slider.dataset.value = slider.dataset.min;
        if (typeof slider.setSliderValue === 'function') {
          slider.setSliderValue(+slider.dataset.min);
        }
      }
    }
    
    // Si l'image était en mode "fit", on la re-fitte à la nouvelle taille.
    // Sinon, on respecte le zoom manuel (avec un clamp au cas où la fenêtre
    // serait devenue trop petite).
    if (this._activeTab && this._activeTab._zoomMode === 'fit') {
      this.fitToWindow();
    } else {
      this.setZoom(this.zoom);
    }
  },

  // ----------------------------------------------------------
  // Applique les dimensions de l'image selon le zoom courant.
  // ----------------------------------------------------------
  _applyZoomDimensions() {
    if (!this.videoEl || !this.videoEl.naturalWidth) return;
    const nW = this.videoEl.naturalWidth;
    const nH = this.videoEl.naturalHeight;
    
    this.videoEl.style.width  = (nW * this.zoom) + 'px';
    this.videoEl.style.height = (nH * this.zoom) + 'px';
    this.videoEl.style.maxWidth = 'none';
    this.videoEl.style.maxHeight = 'none';

    // Si la gomme est active, on synchronise la taille CSS du
    // canvas de travail (le canvas natif garde ses dimensions
    // intrinsèques, seul son affichage change).
    if (this._eraserCanvas) {
      this._eraserCanvas.style.width  = (nW * this.zoom) + 'px';
      this._eraserCanvas.style.height = (nH * this.zoom) + 'px';
    }
  },

  _attachCustomSlider(el, onChange) {
    const fill  = el.querySelector('.custom-slider-fill');
    const thumb = el.querySelector('.custom-slider-thumb');

    const getMin = () => +el.dataset.min;
    const getMax = () => +el.dataset.max;

    const updateVisual = () => {
      const min = getMin();
      const max = getMax();
      const value = +el.dataset.value;
      // Garde-fou : si max === min (division par zéro), on évite NaN.
      const range = Math.max(1, max - min);
      const ratio = (value - min) / range;
      fill.style.width = (ratio * 100) + '%';
      thumb.style.left = (ratio * 100) + '%';
    };

    const setFromClientX = (clientX) => {
      const rect = el.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      const min = getMin();
      const max = getMax();
      const value = Math.round(min + ratio * (max - min));

      // Si la valeur n'a pas réellement changé, on ne fait rien.
      // Ça empêche un setZoom→ResizeObserver→setSliderValue→
      // setFromClientX en boucle de créer des a-coups.
      if (+el.dataset.value === value) return;

      el.dataset.value = value;
      updateVisual();
      onChange(value);
    };

    updateVisual();

    el.addEventListener('mousedown', (e) => {
      e.preventDefault();
      // Met à jour IMMÉDIATEMENT la position au clic (résout le
      // problème "le curseur ne saute pas au clic sur la piste").
      setFromClientX(e.clientX);

      const onMove = (ev) => setFromClientX(ev.clientX);
      const onUp = () => {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    });

    el.setSliderValue = (v) => {
      const min = getMin();
      const max = getMax();
      const newVal = Math.max(min, Math.min(max, Math.round(v)));
      // Idem : si la valeur est déjà la bonne, on ne touche à rien.
      // Ça évite que le rendu visuel du slider soit perturbé par
      // un update qui vient juste après un autre.
      if (+el.dataset.value === newVal) return;
      el.dataset.value = newVal;
      updateVisual();
    };
  },
  
  // ----------------------------------------------------------
  // Active / désactive la teinte d'un bouton d'outil (mode en
  // cours). Utilisé pour signaler visuellement qu'un outil est
  // "armé" (crop en cours, détourage en cours, cartoon ouvert…).
  // ----------------------------------------------------------
  _setToolActive(toolName, active) {
    const btn = this.container.querySelector(`[data-tool="${toolName}"]`);
    if (btn) btn.classList.toggle('active', active);
  },  
  
    // ----------------------------------------------------------
  // Active / désactive l'outil main (pan).
  // ----------------------------------------------------------
  _togglePanMode() {
    this._panMode = !this._panMode;
    const btn = this.container.querySelector('.retouche-pan-btn');
    if (btn) btn.classList.toggle('active', this._panMode);
    if (this.stageEl) {
      this.stageEl.classList.toggle('pan-mode', this._panMode);
      this.stageEl.classList.toggle('pan-active', false);
    }
  },

  // ----------------------------------------------------------
  // Drag de la vue (utilise le scroll du stage).
  // Appelé quand l'utilisateur clique-glisse en mode main.
  // ----------------------------------------------------------
  _startPanDrag(e) {
    if (!this.stageEl) return;
    e.preventDefault();

    const startX = e.clientX;
    const startY = e.clientY;
    const startScrollLeft = this.stageEl.scrollLeft;
    const startScrollTop  = this.stageEl.scrollTop;

    this.stageEl.classList.add('pan-active');

    const onMove = (ev) => {
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      this.stageEl.scrollLeft = startScrollLeft - dx;
      this.stageEl.scrollTop  = startScrollTop  - dy;
    };

    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      this.stageEl.classList.remove('pan-active');
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  },
  
  // ----------------------------------------------------------
  // Formate une taille en octets → "1.2 Mo", "345 Ko", etc.
  // ----------------------------------------------------------
  _formatSize(bytes) {
    if (bytes < 1024) return bytes + ' o';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' Ko';
    return (bytes / (1024 * 1024)).toFixed(2) + ' Mo';
  },


  // ----------------------------------------------------------
  // Applique un BLOB comme nouvelle image de travail.
  // Factorisé car la Gomme a besoin de générer son blob AVANT
  // de cleanup (pour éviter une race condition avec videoEl).
  // ----------------------------------------------------------
  async _applyBlobAsImage(blob, label = '') {
    if (!blob) return;
    this._busy = true;
    try {
      this._removeGuide();
      this._pendingGuide = null;

      // Historique
      if (this.imageSource && this.imageSource.startsWith('blob:')) {
        try {
          const currentBlob = await fetch(this.imageSource).then(r => r.blob());
          this._history.push(currentBlob);
        } catch (e) {
          console.warn('[retouche] impossible d\'empiler l\'historique', e);
        }
      }
      this._redo = [];

      // Révoque l'ancien, crée le nouveau
      if (this.imageSource && this.imageSource.startsWith('blob:')) {
        URL.revokeObjectURL(this.imageSource);
      }
      this.imageSource = URL.createObjectURL(blob);
      this.resultBlob = null;

      this.videoEl.onload = () => {
        this.infoSizeEl.textContent = this._formatSize(blob.size);
        this.infoDimsEl.textContent = `${this.videoEl.naturalWidth} × ${this.videoEl.naturalHeight} px`;
        this.infoEl.hidden = false;
        this.fitToWindow();
      };
      this.videoEl.src = this.imageSource;
      this.videoEl.hidden = false;
      this.videoEl.style.display = 'block';
      this.videoEl.onload();

      const emptyEl = this.container.querySelector('.retouche-stage-empty');
      if (emptyEl) emptyEl.hidden = true;

      this._updateHistoryButtons();
      this._renderTabBar();
      if (label) this.showStatus(label);
    } finally {
      this._busy = false;
    }
  },

  // ----------------------------------------------------------
  // Applique un canvas comme nouvelle image de travail.
  // Convertit en blob puis délègue à _applyBlobAsImage.
  // ----------------------------------------------------------
  async _applyCanvasToImage(canvas, label = '') {
    const blob = await new Promise((resolve) =>
      canvas.toBlob(resolve, 'image/png')
    );
    if (!blob) return;
    return this._applyBlobAsImage(blob, label);
  },

  // ----------------------------------------------------------
  // Annule la dernière opération
  // ----------------------------------------------------------
  // ----------------------------------------------------------
  // Restaure un blob (image) comme image courante.
  // Factorisé pour undo() et redo() qui font exactement la même
  // chose une fois qu'ils ont déterminé LEQUEL blob restaurer.
  // ----------------------------------------------------------
  async _restoreSnapshot(blob, statusLabel) {
    if (this.imageSource && this.imageSource.startsWith('blob:')) {
      URL.revokeObjectURL(this.imageSource);
    }
    this.imageSource = URL.createObjectURL(blob);
    this.resultBlob = null;

    this.videoEl.onload = () => {
      this.infoSizeEl.textContent = this._formatSize(blob.size);
      this.infoDimsEl.textContent = `${this.videoEl.naturalWidth} × ${this.videoEl.naturalHeight} px`;
    };
    this.videoEl.src = this.imageSource;
    this.videoEl.hidden = false;

    // Efface les filtres d'aperçu et remet les sliders à neutre
    this.videoEl.style.filter = '';
    this.container.querySelectorAll('.retouche-slider').forEach(slider => {
      const neutral = slider.dataset.filter === 'hue-rotate' ? 0 : 100;
      slider.value = neutral;
      const lbl = this.container.querySelector(`[data-value-for="${slider.dataset.filter}"]`);
      if (lbl) lbl.textContent = neutral;
    });

    this._updateHistoryButtons();
    this._renderTabBar();
    if (statusLabel) this.showStatus(statusLabel);
  },

  // ----------------------------------------------------------
  // Annuler : passe à l'état précédent.
  // ----------------------------------------------------------
  async undo() {
    if (this._history.length === 0) return;
    this._removeGuide();
    this._pendingGuide = null;

    // 1. Sauvegarder l'état actuel dans _redo (pour pouvoir rétablir)
    if (this.imageSource && this.imageSource.startsWith('blob:')) {
      try {
        const currentBlob = await fetch(this.imageSource).then(r => r.blob());
        this._redo.push(currentBlob);
      } catch (e) {
        console.warn('[retouche] impossible de sauvegarder l\'état pour redo', e);
      }
    }

    // 2. Dépiler l'état précédent
    const previousBlob = this._history.pop();

    // 3. Restaurer
    await this._restoreSnapshot(previousBlob, 'Annulé');
  },

  // ----------------------------------------------------------
  // Rétablir : rejoue l'état qu'on vient d'annuler.
  // ----------------------------------------------------------
  async redo() {
    if (this._redo.length === 0) return;
    this._removeGuide();
    this._pendingGuide = null;

    // 1. Sauvegarder l'état actuel dans _history (pour pouvoir annuler à nouveau)
    if (this.imageSource && this.imageSource.startsWith('blob:')) {
      try {
        const currentBlob = await fetch(this.imageSource).then(r => r.blob());
        this._history.push(currentBlob);
      } catch (e) {
        console.warn('[retouche] impossible de sauvegarder l\'état pour undo', e);
      }
    }

    // 2. Dépiler l'état suivant
    const nextBlob = this._redo.pop();

    // 3. Restaurer
    await this._restoreSnapshot(nextBlob, 'Rétabli');
  },

  // ----------------------------------------------------------
  // Réinitialise à l'image d'origine (avant toute retouche)
  // ----------------------------------------------------------
  async resetToOriginal() {
    if (!this._originalBlob) return;
    this._removeGuide();
    this._pendingGuide = null;

    if (this.imageSource && this.imageSource.startsWith('blob:')) {
      URL.revokeObjectURL(this.imageSource);
    }
    this.imageSource = URL.createObjectURL(this._originalBlob);
    this.resultBlob = null;
    this._history = [];
    this._redo = [];  // reset → redo caduc aussi
    // Reset aussi l'état « modifié » (filtres + flag dirty) :
    // sans ça, un onglet qui avait des sliders bougés avant le
    // reset resterait marqué _dirty = true, et l'auto-save
    // créerait une copie identique à l'original.
    if (this._activeTab) {
      this._activeTab._dirty = false;
      this._activeTab.filterValues = {
        brightness: 100, contrast: 100, saturate: 100, 'hue-rotate': 0
      };
    }

    this.videoEl.onload = () => {
      this.infoSizeEl.textContent = this._formatSize(this._originalBlob.size);
      this.infoDimsEl.textContent = `${this.videoEl.naturalWidth} × ${this.videoEl.naturalHeight} px`;
    };
    this.videoEl.src = this.imageSource;
    this.videoEl.hidden = false;

    // Efface les filtres d'aperçu éventuels et remet les sliders
    this.videoEl.style.filter = '';
    this.container.querySelectorAll('.retouche-slider').forEach(slider => {
      const neutral = slider.dataset.filter === 'hue-rotate' ? 0 : 100;
      slider.value = neutral;
      const lbl = this.container.querySelector(`[data-value-for="${slider.dataset.filter}"]`);
      if (lbl) lbl.textContent = neutral;
    });

    this._updateHistoryButtons();
    this._renderTabBar();
    this.showStatus('Image réinitialisée');
  },

  // ----------------------------------------------------------
  // Active/désactive les boutons d'historique
  // ----------------------------------------------------------
  _updateHistoryButtons() {
    const undoBtn = this.container.querySelector('[data-action="undo"]');
    const redoBtn = this.container.querySelector('[data-action="redo"]');
    const resetBtn = this.container.querySelector('[data-action="reset"]');
    if (undoBtn) undoBtn.disabled = this._history.length === 0;
    if (redoBtn) redoBtn.disabled = this._redo.length === 0;
    if (resetBtn) resetBtn.disabled = this._history.length === 0 && this._redo.length === 0;
  },
  
    // ----------------------------------------------------------
  // Affiche une modale de saisie du nom de l'image.
  // Retourne le nom saisi, ou null si l'utilisateur annule.
  // ----------------------------------------------------------
  _promptForImageName(suggestedName) {
    return new Promise((resolve) => {
      const backdrop = document.createElement('div');
      backdrop.className = 'retouche-name-backdrop';

      backdrop.innerHTML = `
        <div class="retouche-name-modal">
          <h3>Nom de la nouvelle image</h3>
          <input type="text" class="retouche-name-input" value="${this._escapeHtmlName(suggestedName)}" />
          <div class="retouche-name-actions">
            <button class="retouche-name-cancel">Annuler</button>
            <button class="retouche-name-ok primary">Créer</button>
          </div>
        </div>
      `;

      const input = backdrop.querySelector('.retouche-name-input');

      const close = (value) => {
        backdrop.remove();
        document.removeEventListener('keydown', onKey);
        resolve(value);
      };

      const onKey = (e) => {
        if (e.key === 'Escape') close(null);
        if (e.key === 'Enter') close(input.value.trim() || suggestedName);
      };

      backdrop.querySelector('.retouche-name-cancel').addEventListener('click', () => close(null));
      backdrop.querySelector('.retouche-name-ok').addEventListener('click', () => {
        const v = input.value.trim();
        close(v || suggestedName);
      });
      backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop) close(null);
      });
      document.addEventListener('keydown', onKey);

      document.body.appendChild(backdrop);

      // Focus + sélection du nom
      setTimeout(() => {
        input.focus();
        input.select();
      }, 30);
    });
  },

  // ----------------------------------------------------------
  // Échappe une chaîne pour injection dans un attribut HTML.
  // ----------------------------------------------------------
  _escapeHtmlName(str) {
    const div = document.createElement('div');
    div.textContent = String(str);
    return div.innerHTML;
  },
  
  // ----------------------------------------------------------
  // Crée une copie de l'image courante dans la Bibliothèque
  // ----------------------------------------------------------
  async saveAsCopy() {
    if (!this.imageSource) {
      this.showStatus('Aucune image à enregistrer');
      return;
    }

    // Demande un nom à l'utilisateur AVANT d'appliquer les filtres
    // (si l'utilisateur annule, on ne fait rien).
    const baseName = (this.imageName || this._originalName || 'image').replace(/\.[^.]+$/, '');
    const suggestedName = this._generateUniqueName(baseName + '_retouche');
    const chosenName = await this._promptForImageName(suggestedName);
    if (chosenName === null) {
      // Annulé par l'utilisateur
      return;
    }

    // Si des filtres d'aperçu sont actifs (sliders bougés mais pas
    // encore figés dans les pixels), on les applique maintenant.
    await this._applyFiltersIfNeeded();

    try {
      // Récupère un blob à partir de l'image courante
      let blob;
      if (this.imageSource.startsWith('blob:')) {
        blob = await fetch(this.imageSource).then(r => r.blob());
      } else {
        // Cas d'une image déjà convertie en data URL, ou autre source
        const response = await fetch(this.imageSource);
        blob = await response.blob();
      }
      if (!blob) throw new Error("Impossible de lire l'image");

      const src = URL.createObjectURL(blob);
      const finalName = chosenName;

      const asset = {
        id: crypto.randomUUID(),
        name: finalName,
        boxId: null,
        tags: [],
        src,
        currentSrc: src,
        variantOf: null,
        variants: [],
        usageCount: 0,
        source: 'retouche',
        created: Date.now(),
        modified: Date.now()
      };

      this.store.update(s => {
        // Auto-classement : les retouches vont dans la boîte
        // "Créées pour l'histoire".
        const auto = s.boxes?.find(b => b.type === 'auto');
        if (auto) asset.boxId = auto.id;
        s.assets.push(asset);
      });

      this.eventBus.emit('library:import', { count: 1 });

      // Si l'image a été ouverte depuis Comp ou Planche, on met à
      // jour l'objet de la case d'origine pour qu'il pointe vers
      // le nouvel asset (l'image modifiée remplace l'ancienne
      // dans la case).
      this._syncOriginWithAsset(asset.id);

      // Met aussi à jour l'assetId de l'onglet courant, pour que
      // les prochaines modifications (remplacer, créer) partent
      // de la nouvelle image.
      if (this._activeTab) {
        this._activeTab._currentAssetId = asset.id;
      }

      // Active les boutons d'export pour la suite (image actuelle
      // = nouvelle image, donc pas de changement à exporter tant
      // qu'on ne modifie pas).
      const copyBtn = this.container.querySelector('[data-action="save-copy"]');
      if (copyBtn) copyBtn.disabled = true;
      const replaceBtn = this.container.querySelector('[data-action="save-replace"]');
      if (replaceBtn) replaceBtn.disabled = true;

      this.showStatus(`Copie créée : « ${finalName} »`, 4000);
    } catch (err) {
      console.error('[retouche] erreur création de copie', err);
      this.showStatus('Erreur : ' + err.message, 6000);
    }
  },

  // ----------------------------------------------------------
  // Génère un nom unique dans la Bibliothèque
  // (ajoute _2, _3… si le nom est déjà pris)
  // ----------------------------------------------------------
  _generateUniqueName(baseName) {
    const existing = new Set(
      this.store.getState().assets.map(a => a.name)
    );
    if (!existing.has(baseName)) return baseName;
    let i = 2;
    while (existing.has(`${baseName}_${i}`)) i++;
    return `${baseName}_${i}`;
  },

  // ----------------------------------------------------------
  // Met à jour l'objet image d'origine (dans la case Comp/Planche
  // d'où l'image a été ouverte) pour qu'il pointe vers le nouvel
  // assetId. Appelée après "Créer nouvelle image".
  // ----------------------------------------------------------
  _syncOriginWithAsset(newAssetId, tab = null) {
    tab = tab || this._activeTab;
    if (!tab) return;
    if (!tab._originCaseId || !tab._originObjectId) return;

    const c = this.store.getCase(tab._originCaseId);
    if (!c) return;

    // Cherche l'objet dans tous les calques de la case
    let found = false;
    for (const layer of c.layers || []) {
      const obj = (layer.objects || []).find(o => o.id === tab._originObjectId);
      if (obj && obj.type === 'image') {
        obj.assetId = newAssetId;
        c.modified = true;
        found = true;
        break;
      }
    }

    if (found) {
      this.store.update(() => {});
      console.log('[retouche] objet d\'origine mis à jour → assetId =', newAssetId);
    } else {
      console.warn('[retouche] objet d\'origine introuvable (supprimé entre-temps ?)');
    }
  },

  // ----------------------------------------------------------
  // AUTO-SAVE — Étape 1 : à la sortie de l'espace Retouche.
  //
  // Objectif : quand l'utilisateur quitte l'onglet Retouche après
  // avoir fait au moins une retouche, on crée automatiquement une
  // nouvelle version dans l'Album (jamais d'écrasement de l'asset
  // d'origine), et on propage ce nouvel assetId à TOUTES les cases
  // qui utilisaient l'ancien.
  //
  // Garde-fou : `tab._history.length > 0`. Un simple coup d'œil
  // (zoom, pan, changement d'onglet) ne crée pas de copie.
  // ----------------------------------------------------------

  // ----------------------------------------------------------
  // Fige les filtres d'un onglet (sliders Luminosité / Contraste /
  // Saturation / Teinte) dans un blob. Utilise `tab.filterValues`,
  // qui est sauvegardé à chaque changement d'onglet, plutôt que les
  // sliders du DOM (qui ne reflètent que l'onglet actif).
  //
  // Si aucun filtre n'est actif, retourne le blob source tel quel
  // (pas de re-encodage inutile).
  // ----------------------------------------------------------
  async _bakeFiltersForTab(tab) {
    if (!tab || !tab.imageSource) return null;

    const fv = tab.filterValues || {};
    const parts = [];
    for (const key of ['brightness', 'contrast', 'saturate']) {
      const v = fv[key] ?? 100;
      if (v !== 100) parts.push(`${key}(${v}%)`);
    }
    const hue = fv['hue-rotate'] ?? 0;
    if (hue !== 0) parts.push(`hue-rotate(${hue}deg)`);

    // Aucun filtre : on retourne le blob existant.
    if (parts.length === 0) {
      return await fetch(tab.imageSource).then(r => r.blob());
    }

    const img = await this._loadImage(tab.imageSource);
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const ctx = canvas.getContext('2d');
    ctx.filter = parts.join(' ');
    ctx.drawImage(img, 0, 0);
    ctx.filter = 'none';
    return await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
  },

  // ----------------------------------------------------------
  // Génère un nom horodaté unique pour une sauvegarde auto.
  // Format : « image_2026-11-14_15h30m42s » (suffixe _2, _3…
  // ajouté par _generateUniqueName si collision).
  // ----------------------------------------------------------
  _generateTimestampedName(baseName) {
    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, '0');
    const d = String(now.getDate()).padStart(2, '0');
    const h = String(now.getHours()).padStart(2, '0');
    const mn = String(now.getMinutes()).padStart(2, '0');
    const s = String(now.getSeconds()).padStart(2, '0');
    const stamp = `${y}-${m}-${d}_${h}h${mn}m${s}s`;
    // Retire les suffixes _retouche précédents pour ne pas accumuler
    // « image_retouche_retouche_retouche_… » au fil des sessions.
    const base = (baseName || 'image')
      .replace(/_retouche.*$/, '')
      .replace(/\.[^.]+$/, '');
    return this._generateUniqueName(`${base}_${stamp}`);
  },

  // ----------------------------------------------------------
  // Propage un nouvel assetId à TOUS les objets image qui
  // pointaient vers l'ancien. Utilise store.getAssetUsage()
  // (déjà utilisé par replaceOriginalAsset).
  // Retourne le nombre d'objets effectivement mis à jour.
  // ----------------------------------------------------------
  _propagateAssetToUsages(oldAssetId, newAssetId) {
    if (!oldAssetId || !newAssetId) return 0;
    const usages = this.store.getAssetUsage(oldAssetId);
    if (usages.length === 0) return 0;

    let count = 0;
    this.store.update(() => {
      for (const usage of usages) {
        const page = this.store.getPage(usage.pageId);
        if (!page) continue;
        const c = (page.cases || []).find(cc => cc.id === usage.caseId);
        if (!c) continue;
        for (const layer of c.layers || []) {
          const obj = (layer.objects || []).find(o => o.id === usage.objectId);
          if (obj && obj.type === 'image' && obj.assetId === oldAssetId) {
            obj.assetId = newAssetId;
            c.modified = true;
            count++;
          }
        }
      }
    });
    return count;
  },

  // ----------------------------------------------------------
  // Détecte si un asset est « dérivé » (créé/modifié par l'app),
  // auquel cas une nouvelle retouche doit REMPLACER son blob
  // plutôt que créer un énième doublon.
  // Les sources considérées comme dérivées :
  //   - retouche / retouche-autosave (retouche via l'app)
  //   - crop-case (découpe d'image dans Comp)
  //   - case-export (export d'une case vers l'Album)
  // Les autres (import, webcam, openverse, retouche-import)
  // sont des originaux.
  // ----------------------------------------------------------
  _isDerivedAsset(asset) {
    if (!asset) return false;
    const DERIVED = ['retouche', 'retouche-autosave', 'crop-case', 'case-export'];
    return DERIVED.includes(asset.source);
  },

  // ----------------------------------------------------------
  // Remplace le blob d'un asset existant, SANS en créer un nouveau.
  // Met à jour src / currentSrc, marque l'asset comme dérivé (pour
  // que les retouches suivantes repassent par cette branche), et
  // révoque les anciennes URLs blob après un délai (laisse aux
  // <img> de Comp/Planche le temps de se recharger).
  //
  // Retourne true si le remplacement a réussi.
  // ----------------------------------------------------------
  _replaceAssetBlob(assetId, newBlob) {
    if (!assetId || !newBlob) return false;
    const asset = this.store.getAsset(assetId);
    if (!asset) return false;

    const newSrc = URL.createObjectURL(newBlob);
    const oldSrc = asset.src;
    const oldCurrentSrc = asset.currentSrc;

    this.store.update(s => {
      const a = s.assets.find(x => x.id === assetId);
      if (!a) return;
      a.src = newSrc;
      a.currentSrc = newSrc;
      a.modified = Date.now();
      a._blobDirty = true;
      // Marque l'asset comme dérivé pour la prochaine retouche.
      // On perd la source d'origine (import, webcam…) mais c'est
      // acceptable : l'asset est devenu une version de travail.
      a.source = 'retouche-autosave';
    });

    setTimeout(() => {
      if (oldSrc && oldSrc.startsWith('blob:')) URL.revokeObjectURL(oldSrc);
      if (oldCurrentSrc && oldCurrentSrc !== oldSrc && oldCurrentSrc.startsWith('blob:')) {
        URL.revokeObjectURL(oldCurrentSrc);
      }
    }, 2000);

    return true;
  },

  // ----------------------------------------------------------
  // Modale custom : demander à l'utilisateur s'il veut propager
  // la retouche aux autres cases qui utilisent la même image.
  //
  // Retourne Promise<boolean> :
  //   true  → propager à toutes les cases
  //   false → seulement la case d'origine (ou aucune, si pas
  //           de case d'origine)
  //
  // Utilise les classes .app-confirm-* existantes pour rester
  // cohérent avec les autres modales de l'app.
  // ----------------------------------------------------------
  _askPropagation(usageCount) {
    return new Promise((resolve) => {
      const backdrop = document.createElement('div');
      backdrop.className = 'app-confirm-backdrop';
      backdrop.innerHTML = `
        <div class="app-confirm-box" style="max-width: 480px;">
          <h3 style="margin: 0 0 12px 0;">Appliquer la retouche aux autres cases ?</h3>
          <p style="font-size: 14px; line-height: 1.6; margin: 0 0 18px 0;">
            Cette image est utilisée dans <strong>${usageCount} case${usageCount > 1 ? 's' : ''}</strong>.
            Souhaites-tu appliquer la retouche à toutes les cases,
            ou seulement à la case d'origine ?
          </p>
          <div class="app-confirm-actions" style="flex-wrap: wrap; gap: 8px;">
            <button class="app-confirm-cancel" data-action="origin-only">Seulement l'origine</button>
            <button class="app-confirm-ok" data-action="all">Appliquer à toutes</button>
          </div>
        </div>
      `;

      const close = (value) => {
        if (typeof window.__closeModalAnimated === 'function') {
          window.__closeModalAnimated(backdrop, () => {
            backdrop.remove();
            resolve(value);
          });
        } else {
          backdrop.remove();
          resolve(value);
        }
      };

      backdrop.querySelector('[data-action="origin-only"]').addEventListener('click', () => close(false));
      backdrop.querySelector('[data-action="all"]').addEventListener('click', () => close(true));
      backdrop.addEventListener('click', (e) => {
        // Clic hors de la modale = choix safe (case d'origine seulement)
        if (e.target === backdrop) close(false);
      });

      document.body.appendChild(backdrop);
    });
  },

  // ----------------------------------------------------------
  // Modale custom : l'utilisateur retouche une image DÉJÀ dérivée
  // (donc déjà retouchée dans une session précédente). Que faire ?
  //
  //   - « Remplacer l'image »         → on écrase le blob (comportement
  //                                     actuel). Les cases qui utilisent
  //                                     cet assetId voient la nouvelle
  //                                     version automatiquement.
  //   - « Créer une nouvelle version » → on garde l'ancienne version
  //                                      intacte et on en crée une
  //                                      nouvelle (comme pour un original).
  //
  // Retourne Promise<'replace' | 'create'>.
  // Par défaut (clic hors modale) → 'replace' (choix safe : pas de
  // doublon créé par accident).
  // ----------------------------------------------------------
  _askReplaceOrCreate(assetName) {
    return new Promise((resolve) => {
      // Tronque le nom pour ne pas exploser la modale sur les noms
      // très longs générés par les retouches successives.
      const displayName = String(assetName || 'image');
      const truncated = displayName.length > 60
        ? displayName.slice(0, 57) + '…'
        : displayName;

      const backdrop = document.createElement('div');
      backdrop.className = 'app-confirm-backdrop';
      backdrop.innerHTML = `
        <div class="app-confirm-box" style="max-width: 480px;">
          <h3 style="margin: 0 0 12px 0;">Image déjà retouchée</h3>
          <p style="font-size: 14px; line-height: 1.6; margin: 0 0 18px 0;">
            L'image <strong>« ${this._escapeHtmlName(truncated)} »</strong>
            a déjà été retouchée dans une session précédente.
            Souhaites-tu <strong>remplacer</strong> cette version, ou
            <strong>créer une nouvelle version</strong> en gardant l'ancienne ?
          </p>
          <div class="app-confirm-actions" style="flex-wrap: wrap; gap: 8px;">
            <button class="app-confirm-cancel" data-action="create">Créer une nouvelle version</button>
            <button class="app-confirm-ok" data-action="replace">Remplacer l'image</button>
          </div>
        </div>
      `;

      const close = (value) => {
        if (typeof window.__closeModalAnimated === 'function') {
          window.__closeModalAnimated(backdrop, () => {
            backdrop.remove();
            resolve(value);
          });
        } else {
          backdrop.remove();
          resolve(value);
        }
      };

      backdrop.querySelector('[data-action="create"]').addEventListener('click', () => close('create'));
      backdrop.querySelector('[data-action="replace"]').addEventListener('click', () => close('replace'));
      backdrop.addEventListener('click', (e) => {
        // Clic hors modale = choix safe (remplacer, pas de doublon)
        if (e.target === backdrop) close('replace');
      });

      document.body.appendChild(backdrop);
    });
  },

  // ----------------------------------------------------------
  // Sauvegarde un onglet modifié dans l'Album.
  // - Crée toujours un NOUVEL asset (jamais d'écrasement).
  // - Propage le nouvel assetId à toutes les cases concernées.
  // - Réinitialise _history / _redo de l'onglet et pointe
  //   _currentAssetId sur la nouvelle version, pour que les
  //   prochaines retouches continuent depuis cette version.
  //
  // Retourne null si rien à sauvegarder, sinon { name, propagated }.
  // ----------------------------------------------------------
  async _autoSaveTab(tab) {
    if (!tab) return null;
    // Un onglet est « dirty » s'il a un historique (détourage,
    // cartoon, crop…) OU si un filtre a été bougé (_dirty = true).
    const hasHistory = (tab._history || []).length > 0;
    const hasFilters = !!tab._dirty;
    if (!hasHistory && !hasFilters) return null;

    // Feedback visuel pendant le baking des filtres (partie
    // lente : 200-500 ms pour les filtres, 10-50 ms sans).
    // Délai 100 ms : évite le clignotement sur les sauvegardes
    // ultra-rapides, mais apparaît dès que le travail devient
    // perceptible. Le finally plus bas garantit qu'on ne laisse
    // jamais le spinner coincé, même en cas d'erreur.
    this._setStageLoading(true, 'Sauvegarde en cours…', 100);

    try {
      // Prépare le blob final (filtres bakés si besoin).
      const blob = await this._bakeFiltersForTab(tab);
      if (!blob) return null;

    const oldAssetId = tab._currentAssetId;
    const sourceAsset = oldAssetId ? this.store.getAsset(oldAssetId) : null;

    // --- Décision : remplacer ou créer ? ---
    // Si l'asset est DÉJÀ dérivé (retouche précédente, découpe…),
    // on demande à l'utilisateur. Sinon (asset original), on crée
    // directement une nouvelle version sans demander.
    //
    // 'create' est la valeur par défaut pour les originaux, et
    // c'est aussi ce que retourne la modale si l'utilisateur choisit
    // « Créer une nouvelle version ». Le flow « création » ci-dessous
    // s'applique donc aux deux cas (original OU dérivé + choix créer).
     let mode = 'create';
    if (this._isDerivedAsset(sourceAsset)) {
      // Cache le spinner avant la modale (sinon il reste
      // visible derrière le backdrop sombre de la modale).
      this._setStageLoading(false);
      mode = await this._askReplaceOrCreate(sourceAsset.name);
    }

    // --- Cas A : remplacement (asset dérivé, choix "remplacer") ---
    if (mode === 'replace') {
      const ok = this._replaceAssetBlob(oldAssetId, blob);
      if (!ok) {
        console.warn('[retouche] autosave : remplacement impossible', oldAssetId);
        return null;
      }
      tab._history = [];
      tab._redo = [];
      tab._dirty = false;
      // Les filtres ont été bakés dans le blob : on remet les
      // valeurs à neutre pour ne pas re-baker à la prochaine sortie.
      tab.filterValues = {
        brightness: 100, contrast: 100, saturate: 100, 'hue-rotate': 0
      };
      console.log(`[retouche] autosave (remplacement) : "${sourceAsset.name}"`);
      return { name: sourceAsset.name, replaced: true, propagated: 0 };
    }

    // --- Cas B : création d'une nouvelle version ---
    // (asset original, OU asset dérivé + choix "créer")
    const baseName = sourceAsset
      ? sourceAsset.name
      : (tab.imageName || tab._originalName || 'image');

    const src = URL.createObjectURL(blob);
    const finalName = this._generateTimestampedName(baseName);
    const newAssetId = crypto.randomUUID();
    const newAsset = {
      id: newAssetId,
      name: finalName,
      boxId: null,
      tags: ['retouche'],
      src,
      currentSrc: src,
      variantOf: oldAssetId || null,
      variants: [],
      usageCount: 0,
      source: 'retouche-autosave',
      created: Date.now(),
      modified: Date.now()
    };

    this.store.update(s => {
      const auto = s.boxes?.find(b => b.type === 'auto');
      if (auto) newAsset.boxId = auto.id;
      s.assets.push(newAsset);
    });

    // On capture le nombre TOTAL d'usages AVANT de re-pointer la
    // case d'origine (sinon elle n'apparaît plus dans le compte).
    const usagesBefore = oldAssetId
      ? this.store.getAssetUsage(oldAssetId)
      : [];

    // Auto-link vers la case d'origine (si l'image venait de Comp/Planche).
    this._syncOriginWithAsset(newAssetId, tab);

    // Y a-t-il d'autres cases à propager ?
    const remainingUsages = oldAssetId
      ? this.store.getAssetUsage(oldAssetId)
      : [];

    let propagated = 0;
    if (remainingUsages.length > 0) {
      if (usagesBefore.length > 1) {
        // Cache le spinner avant la modale de propagation.
        this._setStageLoading(false);
        // Plusieurs cases utilisent cette image → demander à
        // l'utilisateur s'il veut propager aux autres.
        const doPropagate = await this._askPropagation(usagesBefore.length);
        if (doPropagate) {
          propagated = this._propagateAssetToUsages(oldAssetId, newAssetId);
        }
      } else {
        // Une seule case → pas de question à poser : on re-pointe
        // directement la case restante. C'est le cas typique d'une
        // image ouverte depuis l'Album (pas d'_originCaseId), donc
        // _syncOriginWithAsset n'a pas pu la re-pointer lui-même.
        propagated = this._propagateAssetToUsages(oldAssetId, newAssetId);
      }
    }

    // Le tab continue sa vie sur la nouvelle version.
    tab._currentAssetId = newAssetId;
    tab._history = [];
    tab._redo = [];
    tab._dirty = false;
    // Filtres bakés dans le blob → on remet à neutre.
    tab.filterValues = {
      brightness: 100, contrast: 100, saturate: 100, 'hue-rotate': 0
    };

    console.log(`[retouche] autosave (création) : "${finalName}" (${propagated} propagation(s))`);
    return { name: finalName, replaced: false, propagated };
    } finally {
      // Cache le spinner en sortant, qu'on soit passé par un return
      // (création, remplacement) ou par une exception. Garantit
      // qu'il ne reste jamais coincé à l'écran.
      this._setStageLoading(false);
    }
  },

  // ----------------------------------------------------------
  // Sauvegarde TOUS les onglets modifiés. Appelée au moment où
  // l'utilisateur quitte l'espace Retouche.
  //
  // Multi-onglets : si 3 onglets sont dirty, on crée 3 assets
  // d'un coup et le toast l'indique.
  // ----------------------------------------------------------
  async _autoSaveAllDirtyTabs() {
    const dirtyTabs = this._tabs.filter(t =>
      (t._history || []).length > 0 || t._dirty === true
    );
    if (dirtyTabs.length === 0) return;

    const results = [];
    for (const tab of dirtyTabs) {
      try {
        const r = await this._autoSaveTab(tab);
        if (r) results.push(r);
      } catch (err) {
        console.error('[retouche] erreur autosave sur l\'onglet', tab.name, err);
      }
    }

    if (results.length === 0) return;

    // Met à jour les boutons undo/redo (l'historique du tab actif
    // vient d'être vidé).
    this._updateHistoryButtons();
    this._renderTabBar();

    // Toast de feedback. On distingue :
    //   - remplacements (image déjà dérivée, blob écrasé)
    //   - créations   (image originale, nouvel asset + propagation)
    const replaced = results.filter(r => r.replaced);
    const created = results.filter(r => !r.replaced);
    const totalProp = created.reduce((s, r) => s + r.propagated, 0);
    const propSuffix = totalProp > 0
      ? `, ${totalProp} case${totalProp > 1 ? 's' : ''} mise${totalProp > 1 ? 's' : ''} à jour`
      : '';

    let msg;
    if (results.length === 1) {
      msg = results[0].replaced
        ? `✓ Image mise à jour : « ${results[0].name} »`
        : `✓ Image sauvegardée : « ${results[0].name} »${propSuffix}`;
    } else {
      const parts = [];
      if (created.length > 0) {
        parts.push(`${created.length} créée${created.length > 1 ? 's' : ''}`);
      }
      if (replaced.length > 0) {
        parts.push(`${replaced.length} mise${replaced.length > 1 ? 's' : ''} à jour`);
      }
      msg = `✓ ${parts.join(', ')}${propSuffix}`;
    }
    this._showGlobalToast(msg);
  },

  // ----------------------------------------------------------
  // Toast global : append directement dans document.body, avec
  // la classe .comp-toast (style déjà défini). On l'utilise à la
  // place de showStatus() quand on n'est plus dans l'espace
  // Retouche (le .retouche-status est masqué par .space:not(.active)).
  // ----------------------------------------------------------
  _showGlobalToast(message) {
    const old = document.querySelector('.comp-toast');
    if (old) old.remove();

    const t = document.createElement('div');
    t.className = 'comp-toast';
    t.textContent = message;
    document.body.appendChild(t);

    setTimeout(() => {
      t.classList.add('fade-out');
      setTimeout(() => t.remove(), 400);
    }, 4000);
  },

  // ----------------------------------------------------------
  // Modal de sélection d'un asset dans la Bibliothèque
  // ----------------------------------------------------------
  openLibraryModal() {
    // Supprime un éventuel modal déjà ouvert
    document.querySelectorAll('.retouche-lib-backdrop').forEach(el => el.remove());

    const assets = this.store.getState().assets || [];

    const backdrop = document.createElement('div');
    backdrop.className = 'retouche-lib-backdrop';
    backdrop.style.cssText = `
      position: fixed;
      inset: 0;
      background: rgba(0, 0, 0, 0.65);
      z-index: 2000;
      display: flex;
      align-items: center;
      justify-content: center;
    `;

    if (!assets.length) {
      backdrop.innerHTML = `
        <div class="retouche-lib-modal">
          <div class="retouche-lib-header">
            <h3>Ouvrir depuis l'Album</h3>
            <button class="retouche-lib-close" title="Fermer">✕</button>
          </div>
          <div class="retouche-lib-body">
            <p style="text-align:center;font-size:13px;color:#888;font-style:italic;padding:40px;">
              L'Album est vide.<br>Importez des images dans l'onglet Album.
            </p>
          </div>
        </div>
      `;
    } else {
      // Groupe par genre
      const GENRES = ["personnage", "décor", "objet", "animal", "autre"];
      const groups = {};
      for (const g of GENRES) groups[g] = [];
      const pending = [];
      for (const a of assets) {
        if (a.genre === null || a.genre === undefined) {
          pending.push(a);
        } else {
          const g = GENRES.includes(a.genre) ? a.genre : 'autre';
          groups[g].push(a);
        }
      }

      let body = '';
      if (pending.length) {
        body += `
          <div class="retouche-lib-category">
            <h4>À classer (${pending.length})</h4>
            <div class="retouche-lib-grid">
              ${pending.map(a => `
                <div class="retouche-lib-item" data-asset-id="${a.id}" title="${a.name}">
                  <img src="${a.currentSrc}" alt="${a.name}">
                  <span class="retouche-lib-item-name">${a.name}</span>
                </div>
              `).join('')}
            </div>
          </div>
        `;
      }
      for (const g of GENRES) {
        if (!groups[g].length) continue;
        body += `
          <div class="retouche-lib-category">
            <h4>${g} (${groups[g].length})</h4>
            <div class="retouche-lib-grid">
              ${groups[g].map(a => `
                <div class="retouche-lib-item" data-asset-id="${a.id}" title="${a.name}">
                  <img src="${a.currentSrc}" alt="${a.name}">
                  <span class="retouche-lib-item-name">${a.name}</span>
                </div>
              `).join('')}
            </div>
          </div>
        `;
      }

      backdrop.innerHTML = `
        <div class="retouche-lib-modal">
          <div class="retouche-lib-header">
            <h3>Ouvrir depuis l'Album</h3>
            <button class="retouche-lib-close" title="Fermer">✕</button>
          </div>
          <div class="retouche-lib-body">${body}</div>
        </div>
      `;
    }

    // Fermeture
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) this.closeLibraryModal();
    });
    backdrop.querySelector('.retouche-lib-close').addEventListener('click', () => {
      this.closeLibraryModal();
    });

    // Sélection d'un asset
    backdrop.querySelectorAll('.retouche-lib-item').forEach(item => {
      item.addEventListener('click', () => {
        const assetId = item.dataset.assetId;
        this.closeLibraryModal();
        this.loadAssetById(assetId);
      });
    });

    this._libEscHandler = (e) => {
      if (e.key === 'Escape') this.closeLibraryModal();
    };
    window.addEventListener('keydown', this._libEscHandler);

    document.body.appendChild(backdrop);
  },

  closeLibraryModal() {
    document.querySelectorAll('.retouche-lib-backdrop').forEach(el => el.remove());
    if (this._libEscHandler) {
      window.removeEventListener('keydown', this._libEscHandler);
      this._libEscHandler = null;
    }
  },

  // ----------------------------------------------------------
  // Charge un asset depuis la Bibliothèque
  // ----------------------------------------------------------
  async loadAssetById(assetId, origin = null) {
    const asset = this.store.getAsset(assetId);
    if (!asset) {
      this.showStatus('Asset introuvable');
      return;
    }

    try {
      // Charge le blob depuis l'URL de l'asset
      const blob = await fetch(asset.currentSrc).then(r => r.blob());
      // Crée un "faux" File pour réutiliser loadFile
      const file = new File([blob], asset.name + '.png', { type: blob.type || 'image/png' });
      this.loadFile(file, assetId, origin);
      this.showStatus(`Image chargée : « ${asset.name} »`, 3000);
    } catch (err) {
      console.error('[retouche] erreur chargement asset', err);
      this.showStatus('Erreur : ' + err.message);
    }
  },

  // ----------------------------------------------------------
  // Remplace le blob de l'asset d'origine par l'image courante
  // ----------------------------------------------------------
  async replaceOriginalAsset() {
    if (!this._currentAssetId) {
      this.showStatus('Aucun asset d\'origine à remplacer');
      return;
    }
    if (!this.imageSource) return;

    // Fige les filtres d'aperçu avant de remplacer l'asset.
    await this._applyFiltersIfNeeded();

    const asset = this.store.getAsset(this._currentAssetId);
    if (!asset) {
      this.showStatus('Asset introuvable dans l\'Album');
      return;
    }

    // Vérifie si l'asset est utilisé dans des cases
    const usage = this.store.getAssetUsage(this._currentAssetId);
    if (usage.length > 0) {
      const msg = `Cet asset est utilisé dans ${usage.length} case(s) de Comp. ` +
                  `Remplacer l'image modifiera toutes ses utilisations. Continuer ?`;
      if (!confirm(msg)) return;
    }

    try {
      // Récupère un blob à partir de l'image courante
      let newBlob;
      if (this.imageSource.startsWith('blob:')) {
        newBlob = await fetch(this.imageSource).then(r => r.blob());
      } else {
        newBlob = await fetch(this.imageSource).then(r => r.blob());
      }
      if (!newBlob) throw new Error("Impossible de lire l'image");

      // Crée une nouvelle URL pour l'asset
      const newSrc = URL.createObjectURL(newBlob);
      const oldSrc = asset.src;
      const oldCurrentSrc = asset.currentSrc;

      // Met à jour l'asset
      this.store.update(s => {
        const a = s.assets.find(x => x.id === this._currentAssetId);
        if (a) {
          a.src = newSrc;
          a.currentSrc = newSrc;
          a.modified = Date.now();
          a._blobDirty = true;   // signale à Persistence qu'il faut ré-enregistrer le blob
        }
      });

      // Révoque les anciennes URLs (après un petit délai pour laisser le temps aux images de Comp/Planche de se recharger)
      setTimeout(() => {
        if (oldSrc && oldSrc.startsWith('blob:')) URL.revokeObjectURL(oldSrc);
        if (oldCurrentSrc && oldCurrentSrc !== oldSrc && oldCurrentSrc.startsWith('blob:')) {
          URL.revokeObjectURL(oldCurrentSrc);
        }
      }, 2000);

      this.showStatus(`Asset « ${asset.name} » remplacé`, 4000);
    } catch (err) {
      console.error('[retouche] erreur remplacement asset', err);
      this.showStatus('Erreur : ' + err.message, 6000);
    }
  },
  // ----------------------------------------------------------
  // Construit la chaîne de filtres CSS à partir des sliders
  // ----------------------------------------------------------
  _getFilterString() {
    const sliders = this.container.querySelectorAll('.retouche-slider');
    const parts = [];
    sliders.forEach(slider => {
      const v = +slider.value;
      const filter = slider.dataset.filter;

      // Valeurs neutres : on ignore
      if (filter === 'hue-rotate' && v === 0) return;
      if (filter !== 'hue-rotate' && v === 100) return;

      // hue-rotate prend des degrés, les autres des pourcentages
      if (filter === 'hue-rotate') {
        parts.push(`hue-rotate(${v}deg)`);
      } else {
        parts.push(`${filter}(${v}%)`);
      }
    });
    return parts.join(' ');
  },

  // ----------------------------------------------------------
  // Met à jour l'aperçu CSS (filtres appliqués à l'image affichée)
  // ----------------------------------------------------------
  _updatePreviewFilters() {
    const filterStr = this._getFilterString();
    if (this.videoEl) {
      this.videoEl.style.filter = filterStr;
    }
    // Met à jour l'affichage des valeurs
    this.container.querySelectorAll('.retouche-slider').forEach(slider => {
      const lbl = this.container.querySelector(`[data-value-for="${slider.dataset.filter}"]`);
      if (lbl) lbl.textContent = slider.value;
    });
  },

  // ----------------------------------------------------------
  // Applique les filtres à l'image (fige dans les pixels)
  // ----------------------------------------------------------
  async applyFiltersToImage() {
    if (!this.imageSource) return;
    const filterStr = this._getFilterString();
    if (!filterStr) {
      this.showStatus('Aucun réglage à appliquer');
      return;
    }

    try {
      const img = await this._loadImage(this.imageSource);
      const w = img.naturalWidth;
      const h = img.naturalHeight;

      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');

      // Applique les filtres au dessin
      ctx.filter = filterStr;
      ctx.drawImage(img, 0, 0);
      ctx.filter = 'none';

      // Efface l'aperçu CSS (les filtres sont maintenant dans les pixels)
      this.videoEl.style.filter = '';

      // Remet les sliders à leur valeur neutre
      this.container.querySelectorAll('.retouche-slider').forEach(slider => {
        const neutral = slider.dataset.filter === 'hue-rotate' ? 0 : 100;
        slider.value = neutral;
        const lbl = this.container.querySelector(`[data-value-for="${slider.dataset.filter}"]`);
        if (lbl) lbl.textContent = neutral;
      });

      await this._applyCanvasToImage(canvas, 'Réglages appliqués');
    } catch (err) {
      console.error('[retouche] erreur application filtres', err);
      this.showStatus('Erreur : ' + err.message);
    }
  },
 
  // ----------------------------------------------------------
  // Applique les filtres seulement s'il y en a des actifs.
  // Utilisé avant les sauvegardes (Créer/Remplacer) : comme
  // on n'a plus de bouton "Appliquer", les filtres sont figés
  // implicitement au moment d'exporter.
  // ----------------------------------------------------------
  async _applyFiltersIfNeeded() {
    const filterStr = this._getFilterString();
    if (!filterStr) return;
    await this.applyFiltersToImage();
  }, 
 
  // ----------------------------------------------------------
  // Crop rectangulaire — point d'entrée
  // ----------------------------------------------------------
   // ----------------------------------------------------------
  // Crop rectangulaire — point d'entrée
  // Trace un rectangle ajustable, puis valide ou annule
  // ----------------------------------------------------------
  async startCropRect() {
    if (!this.imageSource) return;

    // Ferme proprement tout autre outil actif (gomme, autre crop…).
    const canProceed = await this._closeActiveTool();
    if (!canProceed) return;

    if (this._cropActive) return;

    this._cropActive = true;
    this._setToolActive('crop-rect', true);
    this.showStatus('Tracez un rectangle. Déplacez-le, redimensionnez-le, puis ✓ ou ✕.', 6000);

    const overlay = document.createElement('div');
    overlay.className = 'retouche-crop-overlay';
    overlay.style.cssText = `
      position: absolute;
      inset: 0;
      z-index: 100;
    `;

    const preview = document.createElement('div');
    preview.className = 'retouche-crop-preview';
    preview.style.cssText = `
      position: absolute;
      border: 2px dashed #3b82f6;
      background: rgba(59, 130, 246, 0.10);
      pointer-events: none;
      display: none;
      box-sizing: border-box;
    `;
    overlay.appendChild(preview);

    this.imageContainerEl.appendChild(overlay);

    const getImageRect = () => this.videoEl.getBoundingClientRect();
    const getLocalCoords = (e) => {
      const r = getImageRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };

    const rectState = { x: 0, y: 0, w: 0, h: 0 };
    let phase = 'drawing'; // 'drawing' | 'locked'
    let startX = 0, startY = 0;
    let dragging = false;

    const handleSize = 10;
    const handles = {};
    const handlePositions = ['nw', 'ne', 'sw', 'se'];

    // --- Options dans le panneau de gauche ---
    const optionsContainer = this.container.querySelector('.retouche-crop-options-container');
    optionsContainer.innerHTML = `
      <div class="retouche-slider-row">
        <label for="crop-rect-feather" style="font-size:11px;">Adoucir</label>
        <input type="range" id="crop-rect-feather" min="0" max="20" step="1" value="0" style="flex:1; min-width:0;">
        <span id="crop-rect-feather-val" style="min-width:32px; text-align:right; font-size:11px; color:var(--fg-inactive);">0 px</span>
      </div>
      <div style="display:flex; gap:6px; margin-top:8px;">
        <button id="crop-rect-validate" class="retouche-tool btn-primary" style="flex:1;">✓ Valider</button>
        <button id="crop-rect-cancel" class="retouche-tool" style="flex:1;">✕ Annuler</button>
      </div>
    `;
    optionsContainer.hidden = false;

    const featherSlider = optionsContainer.querySelector('#crop-rect-feather');
    const featherVal = optionsContainer.querySelector('#crop-rect-feather-val');
    featherSlider.addEventListener('input', () => {
      if (featherVal) featherVal.textContent = featherSlider.value + ' px';
    });

    const updatePreview = () => {
      preview.style.left = rectState.x + 'px';
      preview.style.top = rectState.y + 'px';
      preview.style.width = rectState.w + 'px';
      preview.style.height = rectState.h + 'px';
    };

    const createHandles = () => {
      handlePositions.forEach(pos => {
        const h = document.createElement('div');
        h.className = 'retouche-crop-handle';
        h.dataset.handle = pos;
        h.style.cssText = `
          position: absolute;
          width: ${handleSize}px;
          height: ${handleSize}px;
          background: #ffffff;
          border: 2px solid #3b82f6;
          border-radius: 2px;
          pointer-events: auto;
          z-index: 105;
          box-sizing: border-box;
          cursor: ${pos === 'nw' || pos === 'se' ? 'nwse-resize' : 'nesw-resize'};
        `;
        overlay.appendChild(h);
        handles[pos] = h;
      });
    };

    const updateHandles = () => {
      if (!handles.nw) return;
      const { x, y, w, h } = rectState;
      handles.nw.style.left = (x - handleSize / 2) + 'px';
      handles.nw.style.top  = (y - handleSize / 2) + 'px';
      handles.ne.style.left = (x + w - handleSize / 2) + 'px';
      handles.ne.style.top  = (y - handleSize / 2) + 'px';
      handles.sw.style.left = (x - handleSize / 2) + 'px';
      handles.sw.style.top  = (y + h - handleSize / 2) + 'px';
      handles.se.style.left = (x + w - handleSize / 2) + 'px';
      handles.se.style.top  = (y + h - handleSize / 2) + 'px';
    };

    const lockRectangle = () => {
      phase = 'locked';
      preview.style.pointerEvents = 'auto';
      preview.style.cursor = 'move';
      createHandles();
      updateHandles();
    };

    let lastImgW = 0, lastImgH = 0;
    {
      const r0 = this.videoEl.getBoundingClientRect();
      lastImgW = r0.width;
      lastImgH = r0.height;
    }
    this._cropRefresh = () => {
      const r = this.videoEl.getBoundingClientRect();
      if (lastImgW > 0 && lastImgH > 0 && r.width > 0 && r.height > 0) {
        const sx = r.width / lastImgW;
        const sy = r.height / lastImgH;
        if (sx !== 1 || sy !== 1) {
          rectState.x *= sx;
          rectState.y *= sy;
          rectState.w *= sx;
          rectState.h *= sy;
          lastImgW = r.width;
          lastImgH = r.height;
        }
      }
      updatePreview();
      updateHandles();
    };

    const cleanup = () => {
      overlay.remove();
      optionsContainer.innerHTML = '';
      optionsContainer.hidden = true;
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
      window.removeEventListener('keydown', onKeyDown);
      this._cropActive = false;
      this._cropRefresh = null;
      this._cropCancel = null;
      this._setToolActive('crop-rect', false);
    };

    const validate = async () => {
      const r = getImageRect();
      const scaleX = this.videoEl.naturalWidth / r.width;
      const scaleY = this.videoEl.naturalHeight / r.height;
      const cropX = Math.round(rectState.x * scaleX);
      const cropY = Math.round(rectState.y * scaleY);
      const cropW = Math.round(rectState.w * scaleX);
      const cropH = Math.round(rectState.h * scaleY);

      const featherDisplayPx = +(optionsContainer.querySelector('#crop-rect-feather')?.value || 0);
      const featherNativePx = Math.round(featherDisplayPx * ((scaleX + scaleY) / 2));

      cleanup();
      await this._applyCropRect(cropX, cropY, cropW, cropH, featherNativePx);
    };

    const cancel = () => {
      cleanup();
      this.showStatus('Recadrage annulé');
    };
    this._cropCancel = cancel;

    optionsContainer.querySelector('#crop-rect-validate').addEventListener('click', validate);
    optionsContainer.querySelector('#crop-rect-cancel').addEventListener('click', cancel);

    let resizeHandle = null;
    let resizeStart = null;

    const onMouseDown = (e) => {
      if (e.button !== 0) return;
      const { x, y } = getLocalCoords(e);
      const r = getImageRect();

      if (phase === 'locked' && e.target.classList.contains('retouche-crop-handle')) {
        resizeHandle = e.target.dataset.handle;
        resizeStart = { x, y, rect: { ...rectState } };
        return;
      }

      if (phase === 'locked' && e.target === preview) {
        dragging = true;
        startX = x;
        startY = y;
        return;
      }

      if (phase === 'drawing') {
        if (x < 0 || y < 0 || x > r.width || y > r.height) return;
        dragging = true;
        startX = x;
        startY = y;
        preview.style.display = 'block';
        preview.style.left = startX + 'px';
        preview.style.top = startY + 'px';
        preview.style.width = '0px';
        preview.style.height = '0px';
        rectState.x = startX;
        rectState.y = startY;
        rectState.w = 0;
        rectState.h = 0;
      }
    };

    const onMouseMove = (e) => {
      const { x, y } = getLocalCoords(e);
      const r = getImageRect();

      if (resizeHandle && resizeStart) {
        const dx = x - resizeStart.x;
        const dy = y - resizeStart.y;
        const rect = resizeStart.rect;
        let nx = rect.x, ny = rect.y, nw = rect.w, nh = rect.h;

        if (resizeHandle === 'nw') {
          nx = Math.min(rect.x + rect.w - 10, rect.x + dx);
          ny = Math.min(rect.y + rect.h - 10, rect.y + dy);
          nw = rect.x + rect.w - nx;
          nh = rect.y + rect.h - ny;
        } else if (resizeHandle === 'ne') {
          ny = Math.min(rect.y + rect.h - 10, rect.y + dy);
          nw = Math.max(10, rect.w + dx);
          nh = rect.y + rect.h - ny;
        } else if (resizeHandle === 'sw') {
          nx = Math.min(rect.x + rect.w - 10, rect.x + dx);
          nw = rect.x + rect.w - nx;
          nh = Math.max(10, rect.h + dy);
        } else if (resizeHandle === 'se') {
          nw = Math.max(10, rect.w + dx);
          nh = Math.max(10, rect.h + dy);
        }

        nx = Math.max(0, nx);
        ny = Math.max(0, ny);
        nw = Math.min(nw, r.width - nx);
        nh = Math.min(nh, r.height - ny);

        Object.assign(rectState, { x: nx, y: ny, w: nw, h: nh });
        updatePreview();
        updateHandles();
        return;
      }

      if (dragging && phase === 'locked') {
        const dx = x - startX;
        const dy = y - startY;
        let nx = rectState.x + dx;
        let ny = rectState.y + dy;
        nx = Math.max(0, Math.min(nx, r.width - rectState.w));
        ny = Math.max(0, Math.min(ny, r.height - rectState.h));
        rectState.x = nx;
        rectState.y = ny;
        startX = x;
        startY = y;
        updatePreview();
        updateHandles();
        return;
      }

      if (dragging && phase === 'drawing') {
        const left = Math.min(startX, x);
        const top = Math.min(startY, y);
        const w = Math.abs(x - startX);
        const h = Math.abs(y - startY);
        rectState.x = left;
        rectState.y = top;
        rectState.w = w;
        rectState.h = h;
        updatePreview();
        return;
      }
    };

    const onMouseUp = () => {
      if (resizeHandle) {
        resizeHandle = null;
        resizeStart = null;
        return;
      }
      if (!dragging) return;
      dragging = false;

      if (phase === 'drawing') {
        if (rectState.w < 10 || rectState.h < 10) {
          preview.style.display = 'none';
          return;
        }
        lockRectangle();
      }
    };

    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        cancel();
      } else if (e.key === 'Enter' && phase === 'locked') {
        validate();
      }
    };

    overlay.addEventListener('mousedown', onMouseDown);
    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
    window.addEventListener('keydown', onKeyDown);
  },
  // ----------------------------------------------------------
  // Applique le crop rectangulaire à l'image
  // ----------------------------------------------------------
  async _applyCropRect(x, y, w, h, feather = 0) {
    if (w <= 0 || h <= 0) return;
    if (!this.imageSource) return;

    try {
      const img = await this._loadImage(this.imageSource);
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, x, y, w, h, 0, 0, w, h);

      // Adoucissement : on floute un masque rectangulaire et on
      // l'applique en destination-in. Comme pour le polygone, on
      // limite le feather pour ne pas "manger" toute l'image.
      if (feather > 0) {
        const safeFeather = Math.max(1, Math.min(
          feather,
          Math.floor(Math.min(w, h) / 4)
        ));

        const maskCanvas = document.createElement('canvas');
        maskCanvas.width = w;
        maskCanvas.height = h;
        const mctx = maskCanvas.getContext('2d');
        mctx.fillStyle = '#ffffff';
        mctx.filter = `blur(${safeFeather}px)`;
        // Rectangle avec padding pour que le flou ne soit pas
        // coupé aux bords.
        mctx.fillRect(
          safeFeather * 2,
          safeFeather * 2,
          Math.max(1, w - safeFeather * 4),
          Math.max(1, h - safeFeather * 4)
        );
        mctx.filter = 'none';

        ctx.globalCompositeOperation = 'destination-in';
        ctx.drawImage(maskCanvas, 0, 0);
        ctx.globalCompositeOperation = 'source-over';
      }

      await this._applyCanvasToImage(canvas, 'Recadrage appliqué');
    } catch (err) {
      console.error('[retouche] erreur crop rect', err);
      this.showStatus('Erreur : ' + err.message);
    }
  },
  
  // ----------------------------------------------------------
  // Crop polygone — point d'entrée
  // - Phase 1 (pose) : clic sur le fond = nouveau point.
  // - Fermeture : clic sur le premier point (jaune), ou bouton
  //   "Fermer la forme" si >= 3 points.
  // - Phase 2 (fermée) : boutons Valider/Annuler visibles.
  //   Plus de pose libre. Clic sur un segment = ajoute un sommet
  //   sur la ligne. Drag de sommet = déplace.
  // - Clic droit sur un sommet : supprime.
  // - Échap : annule, Entrée : valide (si fermée).
  // ----------------------------------------------------------
  async startCropPolygon() {
    if (!this.imageSource) return;

    const canProceed = await this._closeActiveTool();
    if (!canProceed) return;

    if (this._cropActive) return;

    this._cropActive = true;
    this._setToolActive('crop-poly', true);
    this.showStatus('Cliquez pour ajouter des points. Cliquez sur le premier point (jaune) pour fermer la forme.', 12000);

    const overlay = document.createElement('div');
    overlay.className = 'retouche-crop-overlay';
    overlay.style.cssText = `
      position: absolute;
      inset: 0;
      z-index: 100;
      cursor: crosshair;
    `;
    this.imageContainerEl.appendChild(overlay);

    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('width', '100%');
    svg.setAttribute('height', '100%');
    svg.style.cssText = 'position: absolute; inset: 0; pointer-events: none;';
    overlay.appendChild(svg);

    const polyline = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
    polyline.setAttribute('fill', 'none');
    polyline.setAttribute('stroke', '#3b82f6');
    polyline.setAttribute('stroke-width', '2');
    polyline.setAttribute('stroke-dasharray', '4 3');
    polyline.setAttribute('stroke-linejoin', 'round');
    svg.appendChild(polyline);

    const previewFill = document.createElementNS('http://www.w3.org/2000/svg', 'polygon');
    previewFill.setAttribute('fill', 'rgba(59, 130, 246, 0.15)');
    previewFill.setAttribute('stroke', 'none');
    previewFill.style.display = 'none';
    svg.appendChild(previewFill);

    const previewLine = document.createElementNS('http://www.w3.org/2000/svg', 'line');
    previewLine.setAttribute('stroke', '#3b82f6');
    previewLine.setAttribute('stroke-width', '1.5');
    previewLine.setAttribute('stroke-dasharray', '3 3');
    previewLine.style.display = 'none';
    svg.appendChild(previewLine);

    const closedPolygon = document.createElementNS('http://www.w3.org/2000/svg', 'polygon');
    closedPolygon.setAttribute('fill', 'rgba(59, 130, 246, 0.25)');
    closedPolygon.setAttribute('stroke', '#22c55e');
    closedPolygon.setAttribute('stroke-width', '2');
    closedPolygon.setAttribute('stroke-linejoin', 'round');
    closedPolygon.style.display = 'none';
    svg.appendChild(closedPolygon);

    const getImageRect = () => this.videoEl.getBoundingClientRect();
    const getLocalCoords = (e) => {
      const r = getImageRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };
    const isInsideImage = (pt) => {
      const r = getImageRect();
      return pt.x >= 0 && pt.y >= 0 && pt.x <= r.width && pt.y <= r.height;
    };

    const points = [];
    let hoverPt = null;
    let draggingIndex = -1;
    let dragStartMouse = null;
    let dragStartPoint = null;
    let isClosed = false;
    let closing = false;
    const pointEls = [];

    // --- Options dans le panneau de gauche ---
    const optionsContainer = this.container.querySelector('.retouche-crop-options-container');
    optionsContainer.innerHTML = `
      <div class="retouche-slider-row">
        <label for="crop-poly-feather" style="font-size:11px;">Adoucir</label>
        <input type="range" id="crop-poly-feather" min="0" max="20" step="1" value="0" style="flex:1; min-width:0;">
        <span id="crop-poly-feather-val" style="min-width:32px; text-align:right; font-size:11px; color:var(--fg-inactive);">0 px</span>
      </div>
      <div class="retouche-slider-row">
        <label style="display:flex; align-items:center; gap:6px; cursor:pointer; width:auto; flex:1;">
          <input type="checkbox" id="crop-poly-invert" style="margin:0;">
          <span>Inverser la sélection</span>
        </label>
      </div>
      <div style="display:flex; gap:6px; margin-top:8px;">
        <button id="crop-poly-validate" class="retouche-tool btn-primary" style="flex:1;">✓ Valider</button>
        <button id="crop-poly-cancel" class="retouche-tool" style="flex:1;">✕ Annuler</button>
      </div>
    `;
    optionsContainer.hidden = false;

    const featherSlider = optionsContainer.querySelector('#crop-poly-feather');
    const featherVal = optionsContainer.querySelector('#crop-poly-feather-val');
    featherSlider.addEventListener('input', () => {
      if (featherVal) featherVal.textContent = featherSlider.value + ' px';
    });

    const distToSegment = (p, a, b) => {
      const dx = b.x - a.x, dy = b.y - a.y;
      const len2 = dx * dx + dy * dy || 1;
      let t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2;
      t = Math.max(0, Math.min(1, t));
      const px = a.x + t * dx, py = a.y + t * dy;
      return Math.hypot(p.x - px, p.y - py);
    };

    const findPointAt = (pt) => {
      for (let i = 0; i < points.length; i++) {
        const d = Math.hypot(pt.x - points[i].x, pt.y - points[i].y);
        if (d < 10) return i;
      }
      return -1;
    };

    const findSegmentNear = (pt) => {
      if (points.length < 2) return null;
      let best = null;
      const n = points.length;
      const segCount = isClosed ? n : n - 1;
      for (let i = 0; i < segCount; i++) {
        const a = points[i];
        const b = points[(i + 1) % n];
        const dx = b.x - a.x, dy = b.y - a.y;
        const len2 = dx * dx + dy * dy || 1;
        let t = ((pt.x - a.x) * dx + (pt.y - a.y) * dy) / len2;
        t = Math.max(0, Math.min(1, t));
        const px = a.x + t * dx, py = a.y + t * dy;
        const d = Math.hypot(pt.x - px, pt.y - py);
        if (!best || d < best.dist) {
          best = { index: i, x: px, y: py, dist: d };
        }
      }
      if (best && best.dist <= 8) return best;
      return null;
    };

    const refreshDisplay = () => {
      if (closing) return;

      if (isClosed) {
        const ptsStr = points.map(p => `${p.x},${p.y}`).join(' ');
        polyline.style.display = 'none';
        previewFill.style.display = 'none';
        previewLine.style.display = 'none';
        closedPolygon.setAttribute('points', ptsStr);
        closedPolygon.style.display = '';
      } else {
        const ptsStr = points.map(p => `${p.x},${p.y}`).join(' ');
        if (points.length >= 2) {
          polyline.setAttribute('points', ptsStr);
          polyline.style.display = '';
        } else {
          polyline.style.display = 'none';
        }
        closedPolygon.style.display = 'none';

        if (hoverPt && points.length > 0 && draggingIndex < 0) {
          const last = points[points.length - 1];
          previewLine.setAttribute('x1', last.x);
          previewLine.setAttribute('y1', last.y);
          previewLine.setAttribute('x2', hoverPt.x);
          previewLine.setAttribute('y2', hoverPt.y);
          previewLine.style.display = '';
        } else {
          previewLine.style.display = 'none';
        }
      }
    };

    const refreshPointEls = () => {
      pointEls.forEach(el => el.remove());
      pointEls.length = 0;

      const canClose = !isClosed && points.length >= 3 && hoverPt &&
        Math.hypot(hoverPt.x - points[0].x, hoverPt.y - points[0].y) < 12;

      points.forEach((p, i) => {
        const dot = document.createElement('div');
        dot.dataset.index = i;
        const isFirst = i === 0;
        const showYellow = isFirst && canClose;
        const isDragging = draggingIndex === i;

        let bg = '#3b82f6';
        if (showYellow) bg = '#facc15';
        else if (isDragging) bg = '#22c55e';

        dot.style.cssText = `
          position: absolute;
          left: ${p.x - 7}px;
          top: ${p.y - 7}px;
          width: 14px;
          height: 14px;
          background: ${bg};
          border: 2px solid #ffffff;
          border-radius: 50%;
          pointer-events: auto;
          cursor: ${isDragging ? 'grabbing' : (showYellow ? 'pointer' : 'grab')};
          box-shadow: 0 1px 3px rgba(0,0,0,0.3);
          z-index: 105;
          box-sizing: border-box;
          transition: background 0.1s;
        `;
        dot.addEventListener('mousedown', (e) => {
          if (closing) return;
          if (e.button !== 0) return;
          e.preventDefault();
          e.stopPropagation();

          if (isFirst && canClose) {
            closePolygon();
            return;
          }

          draggingIndex = i;
          dragStartMouse = getLocalCoords(e);
          dragStartPoint = { x: points[i].x, y: points[i].y };
          refreshPointEls();
          refreshDisplay();
        });
        dot.addEventListener('contextmenu', (e) => {
          e.preventDefault();
          e.stopPropagation();
          if (closing) return;
          if (isClosed) {
            this.showStatus('La forme est fermée — clic droit désactivé.');
            return;
          }
          if (points.length <= 1) {
            cancel();
            return;
          }
          points.splice(i, 1);
          draggingIndex = -1;
          refreshPointEls();
          refreshDisplay();
        });
        overlay.appendChild(dot);
        pointEls.push(dot);
      });

      overlay.style.cursor = canClose ? 'pointer' : 'crosshair';
    };

    const closePolygon = () => {
      if (isClosed) return;
      if (points.length < 3) {
        this.showStatus('Il faut au moins 3 points pour fermer la forme.');
        return;
      }
      isClosed = true;
      hoverPt = null;
      previewLine.style.display = 'none';
      this.showStatus('Forme fermée. Vous pouvez ajuster les points, ajouter des sommets sur la ligne, puis valider ou annuler.');
      
      // Fait pulser le bouton "Valider" pour signaler que la
      // forme est prête à être validée.
      const validateBtn = optionsContainer.querySelector('#crop-poly-validate');
      if (validateBtn) validateBtn.classList.add('ready');
      
      refreshDisplay();
      refreshPointEls();
    };

    const validate = async () => {
      if (closing) return;
      if (!isClosed) {
        this.showStatus('Fermez d\'abord la forme avant de valider.');
        return;
      }
      if (points.length < 3) {
        this.showStatus('Il faut au moins 3 points pour valider.');
        return;
      }
      closing = true;

      const polyStr = points.map(p => `${p.x},${p.y}`).join(' ');
      polyline.style.display = 'none';
      previewLine.style.display = 'none';
      pointEls.forEach(el => el.remove());
      closedPolygon.setAttribute('points', polyStr);
      closedPolygon.style.display = '';
      this.showStatus('Validation…');

      await new Promise(r => setTimeout(r, 300));

      const r = getImageRect();
      const scaleX = this.videoEl.naturalWidth / r.width;
      const scaleY = this.videoEl.naturalHeight / r.height;
      const imgPoints = points.map(p => ({
        x: p.x * scaleX,
        y: p.y * scaleY
      }));

      const featherDisplayPx = +(optionsContainer.querySelector('#crop-poly-feather')?.value || 0);
      const featherNativePx = Math.round(featherDisplayPx * ((scaleX + scaleY) / 2));
      const invert = optionsContainer.querySelector('#crop-poly-invert')?.checked || false;

      cleanup();
      await this._applyCropPolygon(imgPoints, featherNativePx, invert);
    };

    const cancel = () => {
      cleanup();
      this.showStatus('Découpe annulée');
    };
    this._cropCancel = cancel;

    let lastImgW = 0, lastImgH = 0;
    {
      const r0 = this.videoEl.getBoundingClientRect();
      lastImgW = r0.width;
      lastImgH = r0.height;
    }
    this._cropRefresh = () => {
      const r = this.videoEl.getBoundingClientRect();
      if (lastImgW > 0 && lastImgH > 0 && r.width > 0 && r.height > 0) {
        const sx = r.width / lastImgW;
        const sy = r.height / lastImgH;
        if (sx !== 1 || sy !== 1) {
          for (const p of points) {
            p.x *= sx;
            p.y *= sy;
          }
          if (dragStartPoint) {
            dragStartPoint.x *= sx;
            dragStartPoint.y *= sy;
          }
          lastImgW = r.width;
          lastImgH = r.height;
        }
      }
      refreshPointEls();
      refreshDisplay();
    };

    const cleanup = () => {
      overlay.remove();
      optionsContainer.innerHTML = '';
      optionsContainer.hidden = true;
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('mousemove', onMouseMoveGlobal);
      window.removeEventListener('mouseup', onMouseUpGlobal);
      this._cropActive = false;
      this._cropRefresh = null;
      this._cropCancel = null;
      this._setToolActive('crop-poly', false);
    };

    const onMouseDown = (e) => {
      if (closing) return;
      if (e.button !== 0) return;
      if (e.target.closest('div[data-index]')) return;

      const pt = getLocalCoords(e);

      if (isClosed) {
        const seg = findSegmentNear(pt);
        if (seg) {
          points.splice(seg.index + 1, 0, { x: seg.x, y: seg.y });
          refreshPointEls();
          refreshDisplay();
        }
        return;
      }

      if (!isInsideImage(pt)) return;
      points.push(pt);
      refreshPointEls();
      refreshDisplay();
    };

    const onMouseMove = (e) => {
      if (closing) return;
      hoverPt = getLocalCoords(e);

      if (!isClosed) {
        refreshPointEls();
        refreshDisplay();
      } else {
        const seg = findSegmentNear(hoverPt);
        overlay.style.cursor = seg ? 'copy' : 'default';
      }
    };

    const onMouseMoveGlobal = (e) => {
      if (draggingIndex < 0) return;
      const pt = getLocalCoords(e);
      const dx = pt.x - dragStartMouse.x;
      const dy = pt.y - dragStartMouse.y;
      const r = getImageRect();
      let nx = dragStartPoint.x + dx;
      let ny = dragStartPoint.y + dy;
      nx = Math.max(0, Math.min(nx, r.width));
      ny = Math.max(0, Math.min(ny, r.height));
      points[draggingIndex].x = nx;
      points[draggingIndex].y = ny;
      refreshPointEls();
      refreshDisplay();
    };

    const onMouseUpGlobal = () => {
      if (draggingIndex >= 0) {
        draggingIndex = -1;
        refreshPointEls();
        refreshDisplay();
      }
    };

    const onKeyDown = (e) => {
      if (e.key === 'Escape') cancel();
      else if (e.key === 'Enter' && isClosed) validate();
    };

    optionsContainer.querySelector('#crop-poly-validate').addEventListener('click', validate);
    optionsContainer.querySelector('#crop-poly-cancel').addEventListener('click', cancel);

    overlay.addEventListener('mousedown', onMouseDown);
    overlay.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mousemove', onMouseMoveGlobal);
    window.addEventListener('mouseup', onMouseUpGlobal);
    window.addEventListener('keydown', onKeyDown);
  },

  // ----------------------------------------------------------
  // Applique le crop polygone (les pixels extérieurs deviennent
  // transparents, la taille de l'image est conservée)
  // ----------------------------------------------------------
  async _applyCropPolygon(points, feather = 0, invert = false) {
    if (!points || points.length < 3) return;
    if (!this.imageSource) return;

    try {
      const img = await this._loadImage(this.imageSource);
      const w = img.naturalWidth;
      const h = img.naturalHeight;

      // 1. Canvas à la taille de l'IMAGE COMPLÈTE. Beaucoup plus
      // sûr : l'image et le masque sont dans le même repère (0,0),
      // donc pas de risque de décalage comme avec le translate
      // croisé de la version précédente.
      const fullCanvas = document.createElement('canvas');
      fullCanvas.width = w;
      fullCanvas.height = h;
      const fctx = fullCanvas.getContext('2d');

      // 2. Dessine l'image entière (taille native)
      fctx.drawImage(img, 0, 0);

      // 3. Crée le masque (polygone blanc sur transparent, flouté
      //    si feather > 0).
      //    - invert = false : masque = polygone (garde l'intérieur)
      //    - invert = true  : masque = tout SAUF le polygone (garde
      //                       l'extérieur, crée un trou)
      const maskCanvas = document.createElement('canvas');
      maskCanvas.width = w;
      maskCanvas.height = h;
      const mctx = maskCanvas.getContext('2d');

      if (invert) {
        // Remplit tout en blanc, puis soustrait le polygone.
        // Le flou s'applique uniquement au polygone (le fillRect
        // se fait AVANT le filter, sinon les bords du canvas
        // seraient flous).
        mctx.fillStyle = '#ffffff';
        mctx.fillRect(0, 0, w, h);
        mctx.globalCompositeOperation = 'destination-out';
      } else {
        // Fond transparent, on ne dessine que le polygone.
        mctx.fillStyle = '#ffffff';
      }

      mctx.filter = feather > 0 ? `blur(${feather}px)` : 'none';
      mctx.beginPath();
      mctx.moveTo(points[0].x, points[0].y);
      for (let i = 1; i < points.length; i++) {
        mctx.lineTo(points[i].x, points[i].y);
      }
      mctx.closePath();
      mctx.fill();
      mctx.filter = 'none';

      // 4. Applique le masque : tout ce qui est hors du polygone
      //    (même flouté) devient transparent. Comme on est sur le
      //    canvas complet, aucun risque de coupure aux bords de
      //    la bbox — le flou s'épanouit librement.
      fctx.globalCompositeOperation = 'destination-in';
      fctx.drawImage(maskCanvas, 0, 0);
      fctx.globalCompositeOperation = 'source-over';

      // 5. Calcule la zone de copie finale.
      //    - invert = false : on recadre à la bbox du polygone
      //      (+ padding pour le feather).
      //    - invert = true  : on GARDE TOUTE L'IMAGE (l'utilisateur
      //      veut juste percer un trou transparent à l'endroit du
      //      polygone, pas rogner l'image autour).
      let finalX, finalY, finalW, finalH;
      if (invert) {
        finalX = 0;
        finalY = 0;
        finalW = w;
        finalH = h;
      } else {
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (const p of points) {
          if (p.x < minX) minX = p.x;
          if (p.y < minY) minY = p.y;
          if (p.x > maxX) maxX = p.x;
          if (p.y > maxY) maxY = p.y;
        }
        const pad = feather > 0 ? Math.ceil(feather * 2) : 0;
        minX = Math.max(0, Math.floor(minX - pad));
        minY = Math.max(0, Math.floor(minY - pad));
        maxX = Math.min(w, Math.ceil(maxX + pad));
        maxY = Math.min(h, Math.ceil(maxY + pad));
        finalX = minX;
        finalY = minY;
        finalW = Math.max(1, maxX - minX);
        finalH = Math.max(1, maxY - minY);
      }

      // 6. Crée le canvas final et COPIE la zone calculée du
      //    canvas complet (masqué).
      const finalCanvas = document.createElement('canvas');
      finalCanvas.width = finalW;
      finalCanvas.height = finalH;
      const ctx = finalCanvas.getContext('2d');
      ctx.drawImage(fullCanvas, finalX, finalY, finalW, finalH, 0, 0, finalW, finalH);

      await this._applyCanvasToImage(finalCanvas, invert ? 'Découpe inversée appliquée' : 'Découpe appliquée');
    } catch (err) {
      console.error('[retouche] erreur crop polygone', err);
      this.showStatus('Erreur : ' + err.message);
    }
  },

  // ----------------------------------------------------------
  // Ferme proprement l'outil éventuellement actif avant d'en
  // ouvrir un autre. Évite les cumuls (gomme + crop en même
  // temps, etc.).
  //
  // Comportement :
  //   - Si détourage IA en cours → retourne false (on refuse).
  //   - Si gomme active → COMMIT (valide les traits), puis
  //     attend un frame pour que l'image soit chargée.
  //   - Si crop actif → CANCEL (annule le tracé en cours).
  //   - Sinon → retourne true immédiatement.
  //
  // Retourne Promise<boolean> : false = switch refusé.
  // ----------------------------------------------------------
  async _closeActiveTool() {
    // Détourage IA en cours : on ne peut pas switcher.
    if (this.isProcessing) {
      this.showStatus('Traitement en cours, patientez…', 2000);
      return false;
    }

    // Gomme active → valider (c'est le comportement attendu :
    // cliquer sur un autre outil "sort" de la gomme, et comme
    // pour un re-clic sur Gomme, on valide les traits).
    if (this._eraserActive) {
      try {
        await this._commitEraser();
        // Attend un frame pour que videoEl ait fini de charger
        // la nouvelle image, sinon l'outil suivant (crop) lirait
        // une bounding box erronée.
        await new Promise(r => requestAnimationFrame(r));
      } catch (err) {
        console.error('[retouche] erreur commit gomme lors du switch', err);
      }
      return true;
    }

    // Crop actif → annuler (pas de sens à "valider" un tracé
    // rectangulaire/polygonal à moitié fait).
    if (this._cropActive) {
      if (typeof this._cropCancel === 'function') {
        try { this._cropCancel(); }
        catch (err) { console.error('[retouche] erreur cancel crop lors du switch', err); }
      }
      return true;
    }

    return true;
  },

  // ============================================================
  // Gomme (mode dessin direct sur l'image)
  // ============================================================
  // 
  // Principe :
  // - On clone l'image dans un canvas "display" affiché à la place de l'image.
  // - On garde un canvas "base" (l'image d'origine de la session).
  // - Chaque trait est mémorisé dans `_eraserStrokes`.
  // - Pour dessiner, on ajoute le trait au tableau et on l'applique sur le display.
  // - Pour undo (Ctrl+Z), on retire le dernier trait et on redessine tout.
  // - À la sortie du mode gomme, on "aplatit" le display en image source.
  // ============================================================

  async startEraser() {
    if (!this.imageSource) return;

    // Re-clic sur la gomme déjà active → valider (comportement
    // historique conservé).
    if (this._eraserActive) {
      await this._commitEraser();
      return;
    }

    // Ferme proprement tout autre outil actif (crop en cours,
    // détourage IA…). Retourne false si on doit abandonner.
    const canProceed = await this._closeActiveTool();
    if (!canProceed) return;

    try {
      const img = await this._loadImage(this.imageSource);
      const w = img.naturalWidth;
      const h = img.naturalHeight;

      // Création du canvas de base (l'image sans les gommages)
      this._eraserBaseCanvas = document.createElement('canvas');
      this._eraserBaseCanvas.width = w;
      this._eraserBaseCanvas.height = h;
      const bctx = this._eraserBaseCanvas.getContext('2d');
      bctx.drawImage(img, 0, 0);

      // Création du canvas affiché (qui va recevoir les gommages)
      this._eraserCanvas = document.createElement('canvas');
      this._eraserCanvas.width = w;
      this._eraserCanvas.height = h;
      this._eraserCanvas.className = 'retouche-eraser-canvas';
      this._eraserCtx = this._eraserCanvas.getContext('2d');

      // Initialisation de l'historique de la gomme
      this._eraserStrokes = [];
      this._eraserDrawing = false;

      // On cache l'image via style.display (l'attribut 'hidden' est
      // écrasé par la règle CSS .retouche-image { display: block }).
      // On ajoute le canvas par-dessus.
      this.videoEl.style.display = 'none';
      this._eraserCanvas.draggable = false; // empêche le drag natif
      this.imageContainerEl.appendChild(this._eraserCanvas);
      
      this._eraserActive = true;
      this._eraserInitialSource = this.imageSource; // pour annuler tout
      this._applyZoomDimensions();
      
      // Affiche les options et active le bouton
      const options = this.container.querySelector('.retouche-eraser-options');
      if (options) options.hidden = false;
      this._setToolActive('eraser', true);

      // Désactive le pan
      if (this._panMode) this._togglePanMode();

      // Prépare les handlers
      this._eraserDownHandler = (e) => this._eraserDown(e);
      this._eraserMoveHandler = (e) => this._eraserMove(e);
      this._eraserUpHandler = () => this._eraserUp();
      
      // Ajout d'un handler pour Ctrl+Z spécifique à la gomme
      this._eraserKeyHandler = (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key === 'z') {
          e.preventDefault();
          e.stopPropagation();
          this._eraserUndo();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          // Échap annule TOUTE la session de gomme (retour à l'original)
          this._revertEraser();
        }
      };

      this._eraserCanvas.addEventListener('mousedown', this._eraserDownHandler);
      window.addEventListener('mousemove', this._eraserMoveHandler);
      window.addEventListener('mouseup', this._eraserUpHandler);
      window.addEventListener('keydown', this._eraserKeyHandler, true); // capture=true pour passer avant les autres

      this._eraserCanvas.style.cursor = 'none'; // cache le curseur natif
      this._createEraserCursorVisual();
      
      // Suit le pointeur sur le canvas.
      this._eraserMoveCursorHandler = (e) => {
        this._moveEraserCursorVisual(e.clientX, e.clientY);
      };
      // Cache le curseur visuel quand la souris quitte le canvas.
      this._eraserMouseLeaveHandler = () => {
        if (this._eraserCursorEl) {
          this._eraserCursorEl.style.transform = 'translate3d(-9999px, -9999px, 0)';
        }
      };
      
      this._eraserCanvas.addEventListener('mousemove', this._eraserMoveCursorHandler);
      this._eraserCanvas.addEventListener('mouseleave', this._eraserMouseLeaveHandler);
      this._renderEraserState();
      
      this.showStatus('Gomme active. Ctrl+Z pour annuler le dernier trait. Re-cliquez sur "Gomme" pour valider.', 5000);
    } catch (err) {
      console.error('[retouche] erreur démarrage gomme', err);
      this.showStatus('Erreur : ' + err.message);
    }
  },

  _eraserClientToCanvas(e) {
    if (!this._eraserCanvas) return null;
    const rect = this._eraserCanvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    return {
      x: (e.clientX - rect.left) / rect.width * this._eraserCanvas.width,
      y: (e.clientY - rect.top) / rect.height * this._eraserCanvas.height,
      scale: this._eraserCanvas.width / rect.width
    };
  },

  // Cache de la brosse pré-rendue (évite de recalculer un dégradé
  // à chaque mouvement de souris, ce qui causait le lag).
  _eraserBrushCache: {},

  // Récupère (ou génère) l'image de la brosse.
  _getEraserBrush(shape, sizeNative, hardness) {
    // On arrondit la taille au pixel pour maximiser les hits de cache.
    const size = Math.round(sizeNative);
    const cacheKey = `${shape}_${size}_${hardness}`;
    
    if (this._eraserBrushCache[cacheKey]) {
      return this._eraserBrushCache[cacheKey];
    }

    const canvas = document.createElement('canvas');
    // Padding de 2px pour éviter que l'anti-aliasing coupe le bord.
    const r = Math.ceil(size / 2) + 1;
    canvas.width = r * 2;
    canvas.height = r * 2;
    const ctx = canvas.getContext('2d');

    if (shape === 'square') {
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, size, size);
    } else {
      if (hardness >= 100) {
        ctx.fillStyle = '#000';
        ctx.beginPath();
        ctx.arc(r, r, size / 2, 0, Math.PI * 2);
        ctx.fill();
      } else {
        const outerR = size / 2;
        const innerR = outerR * (hardness / 100);
        const grad = ctx.createRadialGradient(r, r, innerR, r, r, outerR);
        grad.addColorStop(0, 'rgba(0,0,0,1)');
        grad.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(r, r, outerR, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    this._eraserBrushCache[cacheKey] = canvas;
    return canvas;
  },

  // Appose le tampon de gomme sur le canvas principal.
  _drawEraserStamp(ctx, x, y, sizeNative, shape, hardness) {
    const brush = this._getEraserBrush(shape, sizeNative, hardness);
    
    ctx.save();
    ctx.globalCompositeOperation = 'destination-out';
    
    // On dessine la brosse pré-rendue en la centrant sur (x, y).
    // C'est quasi instantané pour le processeur.
    const r = brush.width / 2;
    ctx.drawImage(brush, x - r, y - r);
    
    ctx.restore();
  },

  _eraserDown(e) {
    if (!this._eraserActive || !this._eraserCanvas || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const pt = this._eraserClientToCanvas(e);
    if (!pt) return;

    this._eraserDrawing = true;
    
    // On commence un nouveau trait
    this._eraserStrokes.push({
      shape: this._eraserBrushShape,
      size: this._eraserBrushSize,
      hardness: this._eraserBrushHardness,
      points: [{ x: pt.x, y: pt.y, s: pt.scale }]
    });
    
    // On dessine UNIQUEMENT le nouveau point, sans repartir de
    // l'image de base. Redessiner tout le canvas à chaque clic
    // (avec _renderEraserState) faisait "scintiller" les traits
    // précédents à cause de la superposition des dégradés de
    // dureté.
    const currentStroke = this._eraserStrokes[this._eraserStrokes.length - 1];
    const sizeNative = currentStroke.size * pt.scale;
    this._drawEraserStamp(
      this._eraserCtx, pt.x, pt.y, sizeNative, 
      currentStroke.shape, currentStroke.hardness
    );
  },

  _eraserMove(e) {
    if (!this._eraserDrawing || !this._eraserActive) return;
    const pt = this._eraserClientToCanvas(e);
    if (!pt) return;

    // Met à jour la position du curseur visuel même pendant le dessin
    this._moveEraserCursorVisual(e.clientX, e.clientY);

    const currentStroke = this._eraserStrokes[this._eraserStrokes.length - 1];
    const lastPt = currentStroke.points[currentStroke.points.length - 1];
    
    // Évite les points trop proches (économie de perf)
    if (Math.hypot(pt.x - lastPt.x, pt.y - lastPt.y) < 1) return;

    currentStroke.points.push({ x: pt.x, y: pt.y, s: pt.scale });
    
    // Dessin en temps réel
    const sizeNative = currentStroke.size * pt.scale;
    this._drawEraserStamp(
      this._eraserCtx, pt.x, pt.y, sizeNative, 
      currentStroke.shape, currentStroke.hardness
    );
  },

  // Redessine tout le canvas de zéro (Base + tous les traits)
  _renderEraserState() {
    if (!this._eraserCtx) return;
    
    // 1. On repart de l'image de base
    this._eraserCtx.clearRect(0, 0, this._eraserCanvas.width, this._eraserCanvas.height);
    this._eraserCtx.drawImage(this._eraserBaseCanvas, 0, 0);
    
    // 2. On rejoue tous les traits
    this._eraserCtx.save();
    for (const stroke of this._eraserStrokes) {
      for (let i = 0; i < stroke.points.length; i++) {
        const pt = stroke.points[i];
        const sizeNative = stroke.size * pt.s;
        this._drawEraserStamp(
          this._eraserCtx, pt.x, pt.y, sizeNative, 
          stroke.shape, stroke.hardness
        );
      }
    }
    this._eraserCtx.restore();
  },

  _eraserUp() {
    this._eraserDrawing = false;
  },

  // Annule uniquement le dernier trait
  _eraserUndo() {
    if (!this._eraserActive || this._eraserStrokes.length === 0) return;
    this._eraserStrokes.pop();
    this._renderEraserState();
  },

  // Redessine tout le canvas de zéro (Base + tous les traits)
  _renderEraserState() {
    if (!this._eraserCtx) return;
    
    // 1. On repart de l'image de base
    this._eraserCtx.clearRect(0, 0, this._eraserCanvas.width, this._eraserCanvas.height);
    this._eraserCtx.drawImage(this._eraserBaseCanvas, 0, 0);
    
    // 2. On rejoue tous les traits
    this._eraserCtx.save();
    this._eraserCtx.globalCompositeOperation = 'destination-out';
    this._eraserCtx.fillStyle = '#000';

    for (const stroke of this._eraserStrokes) {
      for (let i = 0; i < stroke.points.length; i++) {
        const pt = stroke.points[i];
        const sizeNative = stroke.size * pt.s;
        
        if (stroke.shape === 'square') {
          this._eraserCtx.fillRect(pt.x - sizeNative / 2, pt.y - sizeNative / 2, sizeNative, sizeNative);
        } else {
          this._eraserCtx.beginPath();
          this._eraserCtx.arc(pt.x, pt.y, sizeNative / 2, 0, Math.PI * 2);
          this._eraserCtx.fill();
        }
      }
    }
    this._eraserCtx.restore();
  },

  // Quitte le mode gomme et applique définitivement les changements
  async _commitEraser() {
    if (!this._eraserActive || !this._eraserCanvas) return;

    // Si aucun trait n'a été fait, on ne fait rien (on quitte juste)
    if (this._eraserStrokes.length === 0) {
      this._cleanupEraser();
      return;
    }

    const canvas = this._eraserCanvas;

    // 1. Convertir le canvas en blob AVANT le cleanup.
    //    Le cleanup retire le canvas du DOM et réaffiche videoEl
    //    avec son ancien src. Si on attend après, on a une race
    //    condition (l'image affichée pointe vers un blob en cours
    //    de révocation → placeholder noir).
    const blob = await new Promise((resolve) =>
      canvas.toBlob(resolve, 'image/png')
    );

    if (!blob) {
      console.error('[retouche] _commitEraser : toBlob a renvoyé null');
      this.showStatus('Erreur : impossible de sauvegarder la gomme.');
      this._cleanupEraser();
      return;
    }

    // Log de debug : si le blob fait < 100 octets, le canvas est
    // probablement vide (problème de rendu).
    console.log('[retouche] _commitEraser : blob généré, taille =', blob.size, 'octets');
    if (blob.size < 100) {
      console.warn('[retouche] _commitEraser : blob très petit (canvas vide ?)');
    }

    // 2. Cleanup (retire le canvas, restaure videoEl.style.display)
    this._cleanupEraser();

    // 3. Appliquer le blob via la méthode factorisée
    await this._applyBlobAsImage(blob, 'Gomme appliquée');
  },

  // Annule complètement la session de gomme (Échap)
  _revertEraser() {
    if (!this._eraserActive) return;
    this._cleanupEraser();
    this.showStatus('Gomme annulée');
  },

  _cleanupEraser() {
    if (this._eraserCanvas) {
      if (this._eraserDownHandler) {
        this._eraserCanvas.removeEventListener('mousedown', this._eraserDownHandler);
      }
      this._eraserCanvas.remove();
      this._eraserCanvas = null;
    }
    this._eraserCtx = null;
    this._eraserBaseCanvas = null;
    this._eraserStrokes = null;
    this._eraserActive = false;
    this._eraserDrawing = false;
    
    // Vide le cache de brosse (évite d'accumuler des canvas en mémoire).
    this._eraserBrushCache = {};

    if (this._eraserMoveHandler) {
      window.removeEventListener('mousemove', this._eraserMoveHandler);
      this._eraserMoveHandler = null;
    }
    if (this._eraserUpHandler) {
      window.removeEventListener('mouseup', this._eraserUpHandler);
      this._eraserUpHandler = null;
    }
    if (this._eraserKeyHandler) {
      window.removeEventListener('keydown', this._eraserKeyHandler, true);
      this._eraserKeyHandler = null;
    }

    if (this.videoEl) this.videoEl.style.display = '';    if (this._eraserCanvas) {
      if (this._eraserMoveCursorHandler) {
        this._eraserCanvas.removeEventListener('mousemove', this._eraserMoveCursorHandler);
        this._eraserMoveCursorHandler = null;
      }
      if (this._eraserMouseLeaveHandler) {
        this._eraserCanvas.removeEventListener('mouseleave', this._eraserMouseLeaveHandler);
        this._eraserMouseLeaveHandler = null;
      }
    }
    this._destroyEraserCursorVisual();

    if (this.videoEl) this.videoEl.style.display = '';
    const options = this.container.querySelector('.retouche-eraser-options');
    if (options) options.hidden = true;

    this._setToolActive('eraser', false);
  },
  
  // Crée le div qui sert de curseur visuel.
  _createEraserCursorVisual() {
    if (this._eraserCursorEl) return;
    const el = document.createElement('div');
    el.className = 'eraser-cursor-visual';
    // On le place hors écran au départ pour éviter un flash en (0,0).
    // Il sera positionné correctement au premier mousemove sur le canvas.
    el.style.transform = 'translate3d(-9999px, -9999px, 0)';
    document.body.appendChild(el);
    this._eraserCursorEl = el;

    // Throttle : on stocke la dernière position reçue et on ne
    // l'applique qu'une fois par frame (requestAnimationFrame).
    // Sans ça, une souris à 1000 Hz envoie 1000 mousemove/s, le
    // GPU est saturé et l'affichage prend du retard.
    this._eraserCursorPending = null;
    this._eraserCursorRafId = null;

    this._updateEraserCursorVisual();
  },

  // Supprime le curseur visuel.
  _destroyEraserCursorVisual() {
    if (this._eraserCursorRafId != null) {
      cancelAnimationFrame(this._eraserCursorRafId);
      this._eraserCursorRafId = null;
    }
    this._eraserCursorPending = null;
    if (this._eraserCursorEl) {
      this._eraserCursorEl.remove();
      this._eraserCursorEl = null;
    }
  },

  // Met à jour la taille et la forme du curseur.
  _updateEraserCursorVisual() {
    const el = this._eraserCursorEl;
    if (!el) return;
    el.style.width = this._eraserBrushSize + 'px';
    el.style.height = this._eraserBrushSize + 'px';
    el.style.borderRadius = this._eraserBrushShape === 'circle' ? '50%' : '0';
    // En mode carré ou rond avec dureté 100, la bordure est nette (blanche).
    // En mode flou, on rend la bordure un peu plus discrète.
    if (this._eraserBrushShape === 'circle' && this._eraserBrushHardness < 100) {
      el.style.borderColor = 'rgba(255,255,255,0.5)';
      el.style.boxShadow = '0 0 0 1px rgba(0,0,0,0.3)';
    } else {
      el.style.borderColor = 'rgba(255,255,255,0.9)';
      el.style.boxShadow = '0 0 0 1px rgba(0,0,0,0.5)';
    }
  },

  // Déplace le curseur visuel.
  _moveEraserCursorVisual(clientX, clientY) {
    if (!this._eraserCursorEl) return;

    // Stocke la dernière position reçue, sans appliquer tout de suite.
    this._eraserCursorPending = { x: clientX, y: clientY };

    // Programme une mise à jour au prochain frame si ce n'est pas
    // déjà fait. Tant qu'une frame n'est pas passée, tous les
    // mousemove successifs ne font que mettre à jour
    // _eraserCursorPending, et une seule mise à jour visuelle
    // est faite par frame.
    if (this._eraserCursorRafId != null) return;
    this._eraserCursorRafId = requestAnimationFrame(() => {
      this._eraserCursorRafId = null;
      const pending = this._eraserCursorPending;
      if (!pending || !this._eraserCursorEl) return;
      const x = pending.x - this._eraserBrushSize / 2;
      const y = pending.y - this._eraserBrushSize / 2;
      this._eraserCursorEl.style.transform = `translate3d(${x}px, ${y}px, 0)`;
    });
  },

  // ============================================================
  // Effet cartoon (via image-to-toon)
  // ============================================================
  // Ouvre une modale avec aperçu live. L'utilisateur peut choisir
  // un style (7 presets) et régler les paramètres principaux.
  // L'aperçu est calculé sur une version réduite (600 px max)
  // pour rester fluide. L'application finale se fait en pleine
  // résolution (1600 px max, valeur par défaut de la lib).
  async openToonModal() {
    if (!this.imageSource) {
      this.showStatus('Aucune image ouverte');
      return;
    }

    const canProceed = await this._closeActiveTool();
    if (!canProceed) return;

    this.closeToonModal();
    this._setToolActive('cartoon', true);

    // Charge l'image source pour la preview
    let img;
    try {
      img = await this._loadImage(this.imageSource);
    } catch (err) {
      this.showStatus('Impossible de charger l\'image : ' + err.message);
      return;
    }

    // État des réglages (repris de DEFAULT_CONFIG mais avec des
    // valeurs "safe" et un pas adapté pour chaque slider)
    const state = {
      style: 'cartoon',
      edgeStrength: 0.8,
      edgeThickness: 1,
      posterizeLevels: 8,
      saturation: 1.3,
      smoothness: 3,
      contrast: 1.1,
      brightness: 0.02
    };

    // Token pour invalider les résultats obsolètes (slider bougé
    // pendant qu'un traitement tourne)
    let previewToken = 0;

    // ---- Construit la modale ----
    const backdrop = document.createElement('div');
    backdrop.className = 'retouche-toon-backdrop';
    backdrop.innerHTML = `
      <div class="retouche-toon-modal">
        <div class="retouche-toon-header">
          <h3>🎨 Effet cartoon</h3>
          <button class="retouche-toon-close" title="Fermer">✕</button>
        </div>
        <div class="retouche-toon-body">
          <div class="retouche-toon-controls">
            <label class="retouche-toon-field">
              <span>Style</span>
              <select data-toon="style">
                <option value="cartoon">Cartoon</option>
                <option value="comic">Comic / BD</option>
                <option value="painting">Peinture</option>
                <option value="sketch">Croquis</option>
                <option value="pencil">Crayon</option>
                <option value="marker">Feutre</option>
                <option value="portrait">Portrait</option>
              </select>
            </label>
            <label class="retouche-toon-field">
              <span>Contours</span>
              <input type="range" data-toon="edgeStrength" min="0" max="2" step="0.05" value="${state.edgeStrength}">
              <span class="unit" data-toon-val="edgeStrength">${state.edgeStrength.toFixed(2)}</span>
            </label>
            <label class="retouche-toon-field">
              <span>Épaisseur des contours</span>
              <input type="range" data-toon="edgeThickness" min="0.5" max="3" step="0.1" value="${state.edgeThickness}">
              <span class="unit" data-toon-val="edgeThickness">${state.edgeThickness.toFixed(1)}</span>
            </label>
            <label class="retouche-toon-field">
              <span>Niveaux de couleurs</span>
              <input type="range" data-toon="posterizeLevels" min="2" max="20" step="1" value="${state.posterizeLevels}">
              <span class="unit" data-toon-val="posterizeLevels">${state.posterizeLevels}</span>
            </label>
            <label class="retouche-toon-field">
              <span>Saturation</span>
              <input type="range" data-toon="saturation" min="0" max="2" step="0.05" value="${state.saturation}">
              <span class="unit" data-toon-val="saturation">${state.saturation.toFixed(2)}</span>
            </label>
            <label class="retouche-toon-field">
              <span>Lissage</span>
              <input type="range" data-toon="smoothness" min="0" max="10" step="1" value="${state.smoothness}">
              <span class="unit" data-toon-val="smoothness">${state.smoothness}</span>
            </label>
            <label class="retouche-toon-field">
              <span>Contraste</span>
              <input type="range" data-toon="contrast" min="0.5" max="1.5" step="0.05" value="${state.contrast}">
              <span class="unit" data-toon-val="contrast">${state.contrast.toFixed(2)}</span>
            </label>
            <label class="retouche-toon-field">
              <span>Luminosité</span>
              <input type="range" data-toon="brightness" min="-0.2" max="0.2" step="0.01" value="${state.brightness}">
              <span class="unit" data-toon-val="brightness">${state.brightness.toFixed(2)}</span>
            </label>
          </div>
        </div>
        <div class="retouche-toon-footer">
          <button class="retouche-toon-cancel">Annuler</button>
          <button class="retouche-toon-apply primary">Appliquer à l'image</button>
        </div>
      </div>
    `;

    document.body.appendChild(backdrop);
    this._toonBackdrop = backdrop;

    // --- Drag de la modale via son en-tête ---
    // On attrape l'en-tête (la barre avec le titre) et on suit
    // la souris pour déplacer la modale en left/top. Au départ,
    // la modale est positionnée en right/top (CSS), donc on la
    // "convertit" en left/top au premier mousedown pour que le
    // drag soit cohérent (sinon elle "sauterait").
    const modalEl = backdrop.querySelector('.retouche-toon-modal');
    const headerEl = backdrop.querySelector('.retouche-toon-header');
    if (modalEl && headerEl) {
      let dragState = null;

      const onDragMove = (ev) => {
        if (!dragState) return;
        const dx = ev.clientX - dragState.startX;
        const dy = ev.clientY - dragState.startY;
        modalEl.style.left = (dragState.startLeft + dx) + 'px';
        modalEl.style.top  = (dragState.startTop  + dy) + 'px';
      };

      const onDragEnd = () => {
        if (!dragState) return;
        dragState = null;
        window.removeEventListener('mousemove', onDragMove);
        window.removeEventListener('mouseup', onDragEnd);
      };

      headerEl.addEventListener('mousedown', (ev) => {
        // Ignore le bouton ✕ de fermeture
        if (ev.target.closest('.retouche-toon-close')) return;
        // Bouton gauche uniquement
        if (ev.button !== 0) return;

        ev.preventDefault();

        const rect = modalEl.getBoundingClientRect();
        dragState = {
          startX: ev.clientX,
          startY: ev.clientY,
          startLeft: rect.left,
          startTop: rect.top
        };

        // Bascule en left/top pour un drag fluide
        modalEl.style.left = rect.left + 'px';
        modalEl.style.top = rect.top + 'px';
        modalEl.style.right = 'auto';

        window.addEventListener('mousemove', onDragMove);
        window.addEventListener('mouseup', onDragEnd);
      });
    }

    // Refs
    const applyBtn = backdrop.querySelector('.retouche-toon-apply');

    // On sauvegarde l'image source actuelle pour pouvoir la restaurer
    // si l'utilisateur annule (ferme la fenêtre sans appliquer).
    const originalImageSource = this.imageSource;
    let lastResultCanvas = null; 

    // ---- Fermeture ----
    const close = () => {
      // Si on ferme sans appliquer, on restaure l'image d'origine
      if (this.imageSource !== originalImageSource) {
        URL.revokeObjectURL(this.imageSource);
        this.imageSource = originalImageSource;
        this.videoEl.src = this.imageSource;
      }
      this.closeToonModal();
    };
    backdrop.querySelector('.retouche-toon-close').addEventListener('click', close);
    backdrop.querySelector('.retouche-toon-cancel').addEventListener('click', close);
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) close();
    });
    this._toonEscHandler = (e) => {
      if (e.key === 'Escape') close();
    };
    window.addEventListener('keydown', this._toonEscHandler);

    // ---- Aperçu live ----
    const runPreview = async () => {
      const myToken = ++previewToken;
      const t0 = performance.now();
      // N'affiche le spinner que si le calcul dépasse 150 ms.
      // En dessous, l'utilisateur voit le résultat quasi immédiat
      // sans clignotement du spinner.
      const spinnerTimer = setTimeout(() => {
        if (myToken === previewToken) loadingEl.hidden = false;
      }, 150);

      // Timeout de sécurité : si le traitement dépasse 8 s, on
      // affiche une erreur et on cache le spinner.
      let timeoutId = null;
      const timeoutPromise = new Promise((_, reject) => {
        timeoutId = setTimeout(() => {
          reject(new Error('Timeout : traitement trop long (> 8 s). Essaie une image plus petite ou baisse les réglages.'));
        }, 8000);
      });

      try {
        // Aligne la résolution de la preview sur celle de l'original
        // (l'original est dessiné à 600 px max, cf. le IIFE plus haut).
        // Ainsi les deux canvases ont exactement les mêmes dimensions
        // intrinsèques → même taille visuelle à l'écran.
        // On aligne la résolution de la preview sur celle de
        // l'image originale (1000 px max). Plus la résolution
        // est grande, plus les contours détectés sont fins et
        // proches du rendu final.
        const PREVIEW_MAX_DIM = 1000;
        const srcW = img.naturalWidth || 1;
        const srcH = img.naturalHeight || 1;
        const srcRatio = Math.min(PREVIEW_MAX_DIM / srcW, PREVIEW_MAX_DIM / srcH, 1);
        const targetW = Math.round(srcW * srcRatio);
        const targetH = Math.round(srcH * srcRatio);

        const processingPromise = Toon.toonify(img, {
          ...state,
          maxDimension: PREVIEW_MAX_DIM
        });
        const result = await Promise.race([processingPromise, timeoutPromise]);
        if (timeoutId) clearTimeout(timeoutId);

        const dt = Math.round(performance.now() - t0);
        console.log(`[toon] preview calculée en ${dt} ms`, {
          source: `${srcW}x${srcH}`,
          rendered: result ? `${result.width}x${result.height}` : '?',
          target: `${targetW}x${targetH}`
        });

        if (myToken !== previewToken) return;
        if (result && result.canvas instanceof HTMLCanvasElement) {
          lastResultCanvas = result.canvas;
          
          result.canvas.toBlob((blob) => {
            if (!blob) return;
            const url = URL.createObjectURL(blob);
            if (this.videoEl) {
              // On révoque l'ancienne URL temporaire si elle existait
              if (this.videoEl.src.startsWith('blob:') && this.videoEl.src !== originalImageSource) {
                URL.revokeObjectURL(this.videoEl.src);
              }
              this.imageSource = url;
              this.videoEl.src = url;
            }
          }, 'image/png');
        }
      } catch (err) {
        if (timeoutId) clearTimeout(timeoutId);
        console.error('[retouche] erreur preview toon :', err);
        if (myToken === previewToken) {
          // On affiche un message d'erreur simple dans la console
          // (les canvas de preview ne sont plus affichés dans la modale,
          // la preview se fait directement sur l'image centrale).
          this.showStatus('Erreur d\'aperçu : ' + err.message, 4000);
        }
      } finally {
        clearTimeout(spinnerTimer);
        if (myToken === previewToken) loadingEl.hidden = true;
      }
    };

    let debounceTimer = null;
    const schedulePreview = () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(runPreview, 400);
    };

    // Style
    backdrop.querySelector('[data-toon="style"]').addEventListener('change', (e) => {
      state.style = e.target.value;
      schedulePreview();
    });

    // Sliders
    ['edgeStrength', 'edgeThickness', 'posterizeLevels', 'saturation', 'smoothness', 'contrast', 'brightness'].forEach(key => {
      const input = backdrop.querySelector(`[data-toon="${key}"]`);
      const label = backdrop.querySelector(`[data-toon-val="${key}"]`);
      if (!input) return;
      input.addEventListener('input', (e) => {
        const v = +e.target.value;
        state[key] = v;
        if (label) {
          // Affichage : entier pour posterize/smoothness, 2 décimales sinon
          if (key === 'posterizeLevels' || key === 'smoothness') {
            label.textContent = v;
          } else {
            label.textContent = v.toFixed(2);
          }
        }
        schedulePreview();
      });
    });

    // ---- Appliquer à l'image ----
    applyBtn.addEventListener('click', async () => {
      applyBtn.disabled = true;
      applyBtn.textContent = 'Traitement…';
      try {
        // On génère le rendu FINAL en pleine résolution (comme avant)
        const result = await Toon.toonify(img, state);
        if (!result || !result.canvas) {
          throw new Error('Résultat inattendu de la bibliothèque');
        }
        // Convertit en canvas autonome (au cas où le canvas retourné
        // soit lié à un autre contexte)
        const canvas = document.createElement('canvas');
        canvas.width = result.canvas.width;
        canvas.height = result.canvas.height;
        canvas.getContext('2d').drawImage(result.canvas, 0, 0);

        this.closeToonModal();
        // (On ne restaure PAS l'image originale ici, car on est en train
        // d'appliquer le résultat. La nouvelle image prend le relais).
        // Passe le canvas à la mécanique commune : met à jour
        // imageSource, empile l'historique, active les boutons de sortie.
        await this._applyCanvasToImage(canvas, 'Effet cartoon appliqué');
      } catch (err) {
        console.error('[retouche] erreur application toon', err);
        this.showStatus('Erreur : ' + err.message, 6000);
        applyBtn.disabled = false;
        applyBtn.textContent = 'Appliquer à l\'image';
      }
    });

    // Première preview
    runPreview();
  },

  closeToonModal() {
    if (this._toonEscHandler) {
      window.removeEventListener('keydown', this._toonEscHandler);
      this._toonEscHandler = null;
    }
    document.querySelectorAll('.retouche-toon-backdrop').forEach(el => el.remove());
    this._toonBackdrop = null;
    this._setToolActive('cartoon', false);
  },

  // ----------------------------------------------------------
  // Barre de progression
  // ----------------------------------------------------------
  _setProgressVisible(visible) {
    const el = this.container.querySelector('.retouche-progress');
    if (el) el.hidden = !visible;
  },

  _setProgress(label, ratio) {
    const labelEl = this.container.querySelector('.retouche-progress-label');
    const fillEl = this.container.querySelector('.retouche-progress-fill');
    if (labelEl) labelEl.textContent = label;
    if (fillEl) fillEl.style.width = Math.round(Math.max(0, Math.min(1, ratio)) * 100) + '%';

    // Synchronise le texte de l'overlay sur l'image (si affiché)
    const loadingText = this.container.querySelector('.retouche-stage-loading-text');
    if (loadingText) loadingText.textContent = label;
  },

  // ----------------------------------------------------------
  // Affiche ou cache l'overlay de chargement sur l'image
  // (spinner + texte). Utilisé par le détourage IA pour montrer
  // que le traitement est en cours.
  // ----------------------------------------------------------
  _setStageLoading(visible, text = 'Traitement…', delay = 0) {
    const el = this.container.querySelector('.retouche-stage-loading');
    if (!el) return;

    // Annule un éventuel timer en cours (cas où on cache avant
    // la fin du délai d'apparition).
    if (this._stageLoadingTimer) {
      clearTimeout(this._stageLoadingTimer);
      this._stageLoadingTimer = null;
    }

    if (visible) {
      const txt = el.querySelector('.retouche-stage-loading-text');
      if (txt) txt.textContent = text;

      const show = () => {
        el.hidden = false;
        this._stageLoadingTimer = null;
      };

      if (delay > 0) {
        this._stageLoadingTimer = setTimeout(show, delay);
      } else {
        show();
      }
    } else {
      el.hidden = true;
    }
  },

  // ----------------------------------------------------------
  // Détourage automatique (RMBG-1.4 via Transformers.js ≥ 3.4)
  // ----------------------------------------------------------
  async runBackgroundRemoval() {
    if (!this.imageSource) return;

    // Ferme proprement tout autre outil actif (gomme, crop…).
    // _closeActiveTool vérifie aussi isProcessing, donc si un
    // détourage est déjà en cours, on s'arrête avec un message.
    const canProceed = await this._closeActiveTool();
    if (!canProceed) return;

    this.isProcessing = true;
    this._setToolActive('remove-bg', true);
    this._setProgressVisible(true);
    this._setProgress('Chargement du modèle…', 0);
    // Overlay sur l'image : spinner + texte de statut
    this._setStageLoading(true, 'Chargement du modèle…');

    try {
      const { pipeline } = window.__transformers;
      if (!pipeline) {
        throw new Error("Transformers.js n'est pas chargé.");
      }

      // Initialise le pipeline (une seule fois par session)
      if (!this._bgPipeline) {
        this._bgPipeline = await pipeline(
          'background-removal',
          'briaai/RMBG-1.4',
          {
            progress_callback: (data) => {
              if (data.status === 'progress' && data.total) {
                const pct = Math.round((data.loaded / data.total) * 100);
                this._setProgress(`Chargement : ${pct} %`, pct / 100);
              } else if (data.status === 'done') {
                this._setProgress('Modèle prêt', 1);
              }
            }
          }
        );
      }

      this._setProgress('Détourage en cours…', 1);

      // Le pipeline background-removal attend une URL (string), pas un HTMLImageElement.
      // On passe directement l'URL blob, Transformers.js s'occupe du reste.
      const output = await this._bgPipeline(this.imageSource);

      // output[0] est un RawImage avec le canal alpha déjà appliqué.
      // On le convertit directement en Blob PNG.
         const resultBlob = await this._rawImageToBlob(output[0]);

      // Convertit le blob PNG (avec alpha) en canvas, puis l'applique
      // comme nouvelle image courante via le mécanisme commun
      // (met à jour imageSource, empile l'historique, met à jour les infos).
      const resultUrl = URL.createObjectURL(resultBlob);
      const img = await this._loadImage(resultUrl);
      URL.revokeObjectURL(resultUrl); // on n'en a plus besoin

      const canvas = document.createElement('canvas');
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0);

      await this._applyCanvasToImage(canvas, 'Détourage appliqué');

      this.showStatus("Détourage terminé ✓");
    } catch (err) {
      console.error('[retouche] erreur détourage :', err);
      this.showStatus("Erreur : " + err.message, 6000);
     } finally {
      this.isProcessing = false;
      this._setToolActive('remove-bg', false);
      this._setProgressVisible(false);
      this._setStageLoading(false); // Retire l'overlay sur l'image
    }
  },

  // ----------------------------------------------------------
  // Charge une image depuis une URL et retourne un HTMLImageElement
  // ----------------------------------------------------------
  _loadImage(url) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error("Impossible de charger l'image"));
      img.src = url;
    });
  },

  // ----------------------------------------------------------
  // Extrait un Blob PNG du résultat du pipeline
  // Compatible avec les différentes versions de Transformers.js
  // ----------------------------------------------------------
  async _extractBlobFromOutput(output, originalImg) {
    // Le pipeline background-removal retourne un tableau de RawImage.
    const item = Array.isArray(output) ? output[0] : output;

    // Cas 1 : c'est déjà un Blob
    if (item instanceof Blob) return item;

    // Cas 2 : c'est un RawImage (.data, .width, .height, .channels)
    if (item && item.data && item.width && item.height) {
      const { data, width, height, channels } = item;
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      const imageData = ctx.createImageData(width, height);
      const out = imageData.data;

      if (channels === 4) {
        // RGBA direct
        out.set(data);
        ctx.putImageData(imageData, 0, 0);

      } else if (channels === 3) {
        // RGB, on ajoute un alpha 255
        for (let i = 0, j = 0; i < data.length; i += 3, j += 4) {
          out[j] = data[i];
          out[j + 1] = data[i + 1];
          out[j + 2] = data[i + 2];
          out[j + 3] = 255;
        }
        ctx.putImageData(imageData, 0, 0);

      } else if (channels === 1) {
        // Masque alpha seul : on le compose avec l'image originale
        const w = originalImg.naturalWidth;
        const h = originalImg.naturalHeight;
        canvas.width = w;
        canvas.height = h;

        // Dessine l'image originale
        ctx.drawImage(originalImg, 0, 0, w, h);

        // Prépare le masque (1 canal → alpha)
        const maskCanvas = document.createElement('canvas');
        maskCanvas.width = width;
        maskCanvas.height = height;
        const maskCtx = maskCanvas.getContext('2d');
        const maskImageData = maskCtx.createImageData(width, height);
        for (let i = 0; i < width * height; i++) {
          const v = data[i];
          maskImageData.data[i * 4] = 255;
          maskImageData.data[i * 4 + 1] = 255;
          maskImageData.data[i * 4 + 2] = 255;
          maskImageData.data[i * 4 + 3] = v;
        }
        maskCtx.putImageData(maskImageData, 0, 0);

        // Applique le masque
        ctx.globalCompositeOperation = 'destination-in';
        ctx.drawImage(maskCanvas, 0, 0, w, h);
        ctx.globalCompositeOperation = 'source-over';
      }

      return await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    }

    throw new Error("Format de sortie du modèle non reconnu.");
  },
    // ----------------------------------------------------------
  // Convertit un RawImage (avec alpha) en Blob PNG
  // ----------------------------------------------------------
  async _rawImageToBlob(rawImage) {
    if (!rawImage || !rawImage.data) {
      throw new Error("RawImage invalide.");
    }
    const { data, width, height, channels } = rawImage;

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    const imageData = ctx.createImageData(width, height);
    const out = imageData.data;

    if (channels === 4) {
      out.set(data);
    } else if (channels === 3) {
      for (let i = 0, j = 0; i < data.length; i += 3, j += 4) {
        out[j] = data[i];
        out[j + 1] = data[i + 1];
        out[j + 2] = data[i + 2];
        out[j + 3] = 255;
      }
    } else {
      throw new Error("Format RawImage non supporté (canaux : " + channels + ").");
    }

    ctx.putImageData(imageData, 0, 0);
    return await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
  },

   // ----------------------------------------------------------
  // Affiche ou remplace le guide (rectangle pointillé rouge
  // + assombrissement) sur l'image, en fonction d'un rect
  // en px natifs. Mémorise le guide pour pouvoir le re-afficher
  // via le bouton toggle.
  // ----------------------------------------------------------
  _showGuide(g) {
    this._removeGuideElements();
    if (!g) {
      this._activeGuide = null;
      this._updateGuideToggleButton();
      return;
    }
    this._activeGuide = g;
    this._renderGuideOverlay(g);
    this._updateGuideToggleButton();
  },

  // ----------------------------------------------------------
  // Toggle : cache / ré-affiche l'overlay du guide sans perdre
  // la référence en mémoire.
  // ----------------------------------------------------------
  _toggleGuide() {
    if (!this._activeGuide) return;
    if (this._guideOverlay) {
      this._removeGuideElements();
    } else {
      this._renderGuideOverlay(this._activeGuide);
    }
    this._updateGuideToggleButton();
  },

  // ----------------------------------------------------------
  // Supprime complètement le guide (mémoire + éléments DOM).
  // Appelée quand on change d'image.
  // ----------------------------------------------------------
  _removeGuide() {
    this._activeGuide = null;
    this._removeGuideElements();
    this._updateGuideToggleButton();
  },

  // ----------------------------------------------------------
  // Supprime UNIQUEMENT les éléments graphiques (overlay du
  // guide + bouton toggle). Ne touche pas à _activeGuide.
  // ----------------------------------------------------------
  _removeGuideElements() {
    if (this._guideOverlay) {
      this._guideOverlay.remove();
      this._guideOverlay = null;
    }
    if (this._guideToggleBtn) {
      this._guideToggleBtn.remove();
      this._guideToggleBtn = null;
    }
  },

  // ----------------------------------------------------------
  // Met à jour le bouton toggle (libellé + état).
  // Le recrée à chaque fois : plus simple que de le muter.
  // ----------------------------------------------------------
  _updateGuideToggleButton() {
    if (this._guideToggleBtn) {
      this._guideToggleBtn.remove();
      this._guideToggleBtn = null;
    }
    if (!this._activeGuide) return;
    if (!this.stageEl) return;

    const visible = !!this._guideOverlay;

    const btn = document.createElement('button');
    btn.className = 'retouche-guide-toggle' + (visible ? '' : ' hidden');
    btn.textContent = visible ? '👁 Masquer le guide' : '👁 Afficher le guide';
    btn.addEventListener('click', () => this._toggleGuide());

    this.stageEl.appendChild(btn);
    this._guideToggleBtn = btn;
  },

  // ----------------------------------------------------------
  // Dessine l'overlay du guide (partie graphique uniquement).
  // Le bouton toggle est géré séparément par _updateGuideToggleButton.
  // ----------------------------------------------------------
  _renderGuideOverlay(g) {
    if (this._guideOverlay) {
      this._guideOverlay.remove();
      this._guideOverlay = null;
    }
    if (!g) return;
    if (!this.videoEl || !this.stageEl) return;

    const nW = this.videoEl.naturalWidth;
    const nH = this.videoEl.naturalHeight;

    // Retry robuste : on attend que l'image soit chargée ET que
    // le stage ait une taille. Jusqu'à ~2 secondes (20 tentatives
    // à 100 ms). Évite les abandons silencieux quand on arrive
    // juste sur Retouche et que l'image n'est pas encore prête.
    if (!nW || !nH) {
      if (!this._guideRetryPending) {
        this._guideRetryPending = true;
        this._guideRetryCount = 0;
        setTimeout(() => {
          this._guideRetryPending = false;
          this._renderGuideOverlay(g);
          this._updateGuideToggleButton();
        }, 100);
      }
      return;
    }

    const imgRect = this.videoEl.getBoundingClientRect();
    const stageRect = this.stageEl.getBoundingClientRect();
    if (imgRect.width <= 0 || imgRect.height <= 0) {
      if (!this._guideRetryPending && (this._guideRetryCount || 0) < 20) {
        this._guideRetryPending = true;
        this._guideRetryCount = (this._guideRetryCount || 0) + 1;
        setTimeout(() => {
          this._guideRetryPending = false;
          this._renderGuideOverlay(g);
          this._updateGuideToggleButton();
        }, 100);
      }
      return;
    }
    this._guideRetryCount = 0;  // succès : on remet le compteur à zéro

    // Le scroll du stage : l'overlay est ancré au CONTENU scrollable
    // (pas au viewport). Il faut donc l'inclure dans les positions,
    // sinon dès qu'on scrolle ou qu'on zoome (ce qui introduit du
    // scroll), le guide est décalé de la valeur du scroll.
    const scrollLeft = this.stageEl.scrollLeft;
    const scrollTop  = this.stageEl.scrollTop;

    const imgLeft = imgRect.left - stageRect.left + scrollLeft;
    const imgTop  = imgRect.top  - stageRect.top  + scrollTop;
    const imgW    = imgRect.width;
    const imgH    = imgRect.height;

    const scaleX = imgW / nW;
    const scaleY = imgH / nH;

    const overlay = document.createElement('div');
    overlay.className = 'retouche-guide-overlay';

    const guideType = g.type || 'rect';

    if (guideType === 'polygon' && g.points && g.points.length >= 3) {
      const SVG_NS = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(SVG_NS, 'svg');
      svg.setAttribute('viewBox', `0 0 ${nW} ${nH}`);
      svg.setAttribute('preserveAspectRatio', 'none');
      svg.style.position = 'absolute';
      svg.style.left = imgLeft + 'px';
      svg.style.top = imgTop + 'px';
      svg.style.width = imgW + 'px';
      svg.style.height = imgH + 'px';
      svg.style.pointerEvents = 'none';
      svg.style.overflow = 'hidden';

      const polyD = g.points.map((p, i) =>
        `${i === 0 ? 'M' : 'L'}${p.x},${p.y}`
      ).join(' ') + ' Z';
      const outerRectD = `M0,0 L${nW},0 L${nW},${nH} L0,${nH} Z`;

      const dark = document.createElementNS(SVG_NS, 'path');
      dark.setAttribute('d', outerRectD + ' ' + polyD);
      dark.setAttribute('fill', 'rgba(0,0,0,0.45)');
      dark.setAttribute('fill-rule', 'evenodd');
      dark.setAttribute('pointer-events', 'none');
      svg.appendChild(dark);

      const poly = document.createElementNS(SVG_NS, 'polygon');
      poly.setAttribute('points',
        g.points.map(p => `${p.x},${p.y}`).join(' '));
      poly.setAttribute('fill', 'none');
      poly.setAttribute('stroke', '#ef4444');
      poly.setAttribute('stroke-width', '2');
      poly.setAttribute('stroke-dasharray', '6 4');
      poly.setAttribute('vector-effect', 'non-scaling-stroke');
      poly.setAttribute('pointer-events', 'none');
      svg.appendChild(poly);

      overlay.appendChild(svg);

      const minX = Math.min(...g.points.map(p => p.x));
      const minY = Math.min(...g.points.map(p => p.y));
      const label = document.createElement('div');
      label.className = 'retouche-guide-label';
      label.textContent = 'Zone visible dans la case';
      label.style.left = (imgLeft + minX * scaleX) + 'px';
      label.style.top = (imgTop + minY * scaleY) + 'px';
      overlay.appendChild(label);
    } else {
      const left = imgLeft + g.x * scaleX;
      const top  = imgTop  + g.y * scaleY;
      const w    = g.w * scaleX;
      const h    = g.h * scaleY;

      const darks = [
        { x: imgLeft, y: imgTop, w: imgW, h: top - imgTop },
        { x: imgLeft, y: top + h, w: imgW, h: (imgTop + imgH) - (top + h) },
        { x: imgLeft, y: top, w: left - imgLeft, h: h },
        { x: left + w, y: top, w: (imgLeft + imgW) - (left + w), h: h }
      ];
      darks.forEach(d => {
        if (d.w <= 0 || d.h <= 0) return;
        const div = document.createElement('div');
        div.className = 'retouche-guide-darken';
        div.style.left = d.x + 'px';
        div.style.top = d.y + 'px';
        div.style.width = d.w + 'px';
        div.style.height = d.h + 'px';
        overlay.appendChild(div);
      });

      const frame = document.createElement('div');
      frame.className = 'retouche-guide-frame';
      frame.style.left = left + 'px';
      frame.style.top = top + 'px';
      frame.style.width = w + 'px';
      frame.style.height = h + 'px';
      overlay.appendChild(frame);

      const label = document.createElement('div');
      label.className = 'retouche-guide-label';
      label.textContent = 'Zone visible dans la case';
      label.style.left = left + 'px';
      label.style.top = top + 'px';
      overlay.appendChild(label);
    }

    this.stageEl.appendChild(overlay);
    this._guideOverlay = overlay;
  },

  // ----------------------------------------------------------
  // Affiche un message de statut
  // ----------------------------------------------------------
  showStatus(message, duration = 3000) {
    this.statusEl.textContent = message;
    this.statusEl.hidden = false;
    if (this._statusTimer) clearTimeout(this._statusTimer);
    this._statusTimer = setTimeout(() => {
      this.statusEl.hidden = true;
    }, duration);
  },
  // ----------------------------------------------------------
  // Rendu (appelé par le store)
  //
  // Ferme les onglets dont l'asset d'origine n'existe plus dans
  // le projet courant (cas : changement de projet, import JSON,
  // suppression d'asset). Les onglets issus d'un fichier local
  // (sans _currentAssetId) ne sont JAMAIS fermés.
  // ----------------------------------------------------------
  render(state) {
    if (this._tabs.length === 0) return;

    const assetIds = new Set((state.assets || []).map(a => a.id));
    const orphanIds = [];
    for (const t of this._tabs) {
      if (t._currentAssetId && !assetIds.has(t._currentAssetId)) {
        orphanIds.push(t.id);
      }
    }
    if (orphanIds.length === 0) return;

    // skipSave: true → ne pas sauvegarder les onglets orphelins.
    // Leur asset d'origine a disparu (suppression manuelle, changement
    // de projet, import JSON) : sauvegarder recréerait une copie d'un
    // asset que l'utilisateur vient de supprimer volontairement.
    for (const id of orphanIds) {
      this._closeTab(id, { skipSave: true });
    }
  },
  // ----------------------------------------------------------
  // Nettoyage
  // ----------------------------------------------------------
  destroy() {
    if (this.imageSource && this.imageSource.startsWith('blob:')) {
      URL.revokeObjectURL(this.imageSource);
    }
    if (this._resizeObserver) {
      this._resizeObserver.disconnect();
      this._resizeObserver = null;
    }
    this._history = [];
    this.container.innerHTML = '';
  }
};

export default RetoucheModule;