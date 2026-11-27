// ============================================================
// Module Planche — V3
// Gestes simplifiés :
//   - Fond : clic+glisser = nouvelle case
//   - Case non sélectionnée : clic = sélection, clic+glisser = drag
//   - Case sélectionnée : clic = bascule sculpt ↔ poignées
//   - Maj+clic = ouvrir Comp
//   - Ctrl + redimensionnement = resize sans scaling du contenu
// ============================================================

import { DEFAULT_STROKE } from '../core/store.js';
import { buildFontOptionsHTML } from '../core/fonts.js';
import { EMANATAS } from '../core/emanatas.js';
import CompModule from './comp.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

const PlancheModule = {
  container: null,
  store: null,
  eventBus: null,

  viewport: null,
  pageWrapEl: null,
  pageEl: null,
  svgLayer: null,
  propsEl: null,
  marginsEl: null,
  rulerH: null,
  rulerV: null,
  cursorH: null,
  cursorV: null,

  zoom: 1,
  // Forme utilisée par défaut quand on trace une case sur le fond,
  // et quand on clique sur les boutons "Dessiner des cases".
  // 'rect' ou 'ellipse'. Reste sur le dernier choix de l'utilisateur.
  caseShape: 'rect',

  // Mode de création de case :
  //   'place' → clic sur [Rect]/[Ovale] crée une case au centre
  //   'draw'  → clic sur [Rect]/[Ovale] choisit la forme,
  //             puis drag sur le fond dessine la case
  // Défaut 'place' pour éviter les créations accidentelles de case
  // par un clic qui traîne sur le fond.
  _caseMode: 'place',
  sculptMode: false,
  // Mode "étirement sans contenu" : activé par un 2e clic sur une case
  // déjà sélectionnée. Dans ce mode, les poignées de resize deviennent
  // pleines (bleues) et le redimensionnement n'affecte PAS le contenu :
  // les objets restent à leur position visuelle sur la page, la case
  // s'étend autour d'eux. Équivalent à maintenir Ctrl pendant le drag.
  _contentResizeMode: false,

  // Mode "sélection multiple" (Q1a : persistant jusqu'à désactivation).
  // En mode actif :
  //   - drag sur le fond → trace un rectangle de sélection
  //   - les cases qui intersectent le rectangle sont sélectionnées
  //   - drag sur une case sélectionnée → déplace tout le groupe
  //   - les cases verrouillées peuvent être sélectionnées mais pas déplacées
  _multiSelectMode: false,

  // Mode "sélection simple" : cliquer sur le FOND de la page ne crée
  // pas de case, ça désélectionne simplement. Utile pour "cliquer à
  // côté" sans risquer de dessiner une case par accident. Exclusif
  // avec _multiSelectMode (activer l'un désactive l'autre).
  // Le clic sur une CASE existante continue de fonctionner normalement.
  _simpleSelectMode: false,
  _multiSelection: new Set(),
  selectedCaseId: null,
  selectedPageTextId: null,
  dragThreshold: 4,

  // Empêche l'auto-ouverture de la modale de templates pendant
  // qu'un template est en cours d'application.
  _applyingLayout: false,

  skipDeleteConfirm: false,

  // ----------------------------------------------------------
  // Historique undo/redo (snapshots de la page courante)
  // ----------------------------------------------------------
  _history: [],          // pile de snapshots { json, state } (le dernier = état courant)
  _historyRedo: [],      // pile de redo (remplie par undo, vidée par push)
  _historyLimit: 20,     // 20 opérations annulables max
  _historyDebounce: null,// timer du debounce de push
  _historyPushing: false,// flag anti-réentrance pendant la restauration

  // État du tiroir de navigation entre pages (miniatures)
  _pagesDrawerOpen: false,
  _pagesDrawerEl: null,

  // État d'ouverture/fermeture des tiroirs du panneau Propriétés.
  // true = ouvert, false = fermé.
  // ptext-* = tiroirs du TEXTE LIBRE de page (préfixés pour ne pas
  // entrer en collision avec les tiroirs des cases).
  _drawers: {
    size: true, contours: true, stack: true, page: true, guides: true,
    forme: true,
    'drawing-tools': true, 'pages-tools': true,
    'ptext-size': true, 'ptext-text': true
  },
    _previewInPlace: false,
  // ----------------------------------------------------------
  // INIT
  // ----------------------------------------------------------
  init(container, store, eventBus) {
    this.container = container;
    this.store = store;
    this.eventBus = eventBus;

    this.renderLayout();
    this.attachToolbarEvents();
    this.attachKeyboardEvents();
    this.renderProps();
    this._updateDrawCaseBtnState();
    this._updateMultiSelectBtnState();
    this._updateSimpleSelectBtnState();
    this._updateCaseModeBtnsState();

    // Fit à l'entrée dans l'onglet Planche + nettoyage de la mémoire.
    this.eventBus.on('space:changed', ({ space }) => {
      // Nettoyage de sécurité : si on quitte l'Album (pour aller
      // sur Planche, Comp ou Retouche), on efface la mémoire de
      // la case cible. Ça évite qu'un import ultérieur depuis
      // l'Album ne remplisse une vieille case par erreur.
      // (Si on va vers Planche via le bouton d'une image,
      // bibliotheque.js a déjà consommé et effacé cette mémoire
      // avant même le changement d'espace.)
      if (space !== 'bibliotheque') {
        this._pendingImageTargetCaseId = null;
      }

      if (space !== 'planche') return;
      requestAnimationFrame(() => this.fitToViewport());
    });

    // Fit au premier affichage (démarrage de l'appli sur Planche).
    // On attend que le viewport ait ses dimensions calculées,
    // sinon clientWidth peut être 0.
    requestAnimationFrame(() => {
      requestAnimationFrame(() => this.fitToViewport());
    });

    // Recalcule la largeur max du viewport au resize de la fenêtre
    window.addEventListener('resize', () => {
      requestAnimationFrame(() => this._updateViewportWidth());
    });

    // Historique : toute modification du store (hors silencieuses)
    // programme un push différé (debounce 400 ms).
    // Le flag _historyPushing évite les pushs parasites pendant
    // la restauration d'un snapshot.
    this.store.subscribe(() => this._scheduleHistoryPush());
  },

  // ----------------------------------------------------------
  // Layout
  // ----------------------------------------------------------
  renderLayout() {
    this.container.innerHTML = `
      <div class="planche-root">
        <div class="planche-topbar">
          <div class="planche-topbar-left">
            <button data-action="zoom-out" title="Zoom arrière">−</button>
            <div class="custom-slider zoom-slider" data-min="10" data-max="100" data-value="100">
              <div class="custom-slider-track">
                <div class="custom-slider-fill"></div>
              </div>
              <div class="custom-slider-thumb"></div>
            </div>
            <button data-action="zoom-in" title="Zoom avant">+</button>
            <span class="zoom-label">100 %</span>
            <button data-action="zoom-reset" title="Zoom 100 %">⟲</button>
            <button data-action="fit" title="Ajuster à la fenêtre">⤢</button>
          </div>
          <div class="planche-topbar-center">
            <button data-tool="preview-inplace" title="Prévisualiser la page (en place)">👁</button>
            <button data-tool="preview-print" title="Prévisualiser / exporter">
              <img src="assets/icon-book.svg" alt="" class="planche-topbar-icon">
            </button>
          </div>
          <div class="planche-topbar-right">
            <button data-tool="lock-all" title="Tout cadenasser / décadenasser">
              <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" style="display:block;">
                <rect x="3" y="11" width="18" height="11" rx="2"/>
                <path d="M7 11V7a5 5 0 0 1 10 0v4"/>
              </svg>
            </button>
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
            <div class="planche-topbar-sep"></div>
            <button data-action="delete" class="planche-delete-btn" title="Supprimer la case sélectionnée" disabled>🗑</button>
          </div>
        </div>

        <div class="planche-body">
          <div class="planche-tools">
            <!-- Tiroir "Sélection" : simple + multiple -->
            <div class="planche-drawer" data-drawer-id="selection-tools">
              <button class="planche-drawer-header" data-action="toggle-drawer" data-drawer-id="selection-tools" type="button">
                <span class="planche-drawer-arrow">▼</span>
                <span class="planche-drawer-title">Sélection</span>
                <span class="planche-drawer-icon">⬚</span>
              </button>
              <div class="planche-drawer-body">
                <div class="planche-selection-tools">
                  <!-- Sélection simple : clic sur le fond = désélection, pas de case -->
                  <button class="planche-select-tool-btn" data-tool="simple-select" title="Sélection simple (cliquer sur le fond ne dessine pas de case)">
                    <svg viewBox="0 0 16 16" width="18" height="18" fill="currentColor" style="display:block;">
                      <path d="M3 1.5 L3 12 L6 9 L8 13 L10 12 L8 8 L12 8 Z"/>
                    </svg>
                  </button>
                  <!-- Sélection multiple : drag sur le fond = rectangle de sélection -->
                  <button class="planche-select-tool-btn" data-tool="multi-select" title="Sélection multiple">
                    <span class="icon-select-multi" aria-hidden="true"></span>
                  </button>
                </div>
              </div>
            </div>

            <!-- Tiroir "Outils de dessin" : Cases + Image -->
            <div class="planche-drawer" data-drawer-id="drawing-tools">
              <button class="planche-drawer-header" data-action="toggle-drawer" data-drawer-id="drawing-tools" type="button">
                <span class="planche-drawer-arrow">▼</span>
                <span class="planche-drawer-title">Outils de dessin</span>
                <span class="planche-drawer-icon">✎</span>
              </button>
              <div class="planche-drawer-body">
                <!-- Bloc "Cases" (dessin de cases) -->
                <div class="planche-draw-cases-box">
                  <div class="planche-draw-cases-title">Cases</div>
                  <div class="planche-draw-cases-buttons">
                    <button class="planche-draw-case-btn" data-add-case="rect" title="Case rectangulaire">
                      <img src="assets/icon-case-carr%C3%A9e-plus.svg" alt="" class="planche-draw-case-icon">
                    </button>
                    <button class="planche-draw-case-btn" data-add-case="ellipse" title="Case ovale">
                      <img src="assets/icon-case-ovale-plus.svg" alt="" class="planche-draw-case-icon">
                    </button>
                  </div>
                  <!-- Choix du mode : Poser (action ponctuelle) ou
                       Dessiner (tracé à la souris sur le fond). -->
                  <div class="planche-case-mode-buttons">
                    <button class="planche-case-mode-btn" data-case-mode="place" title="Poser : un clic sur une forme crée une case au centre">Poser</button>
                    <button class="planche-case-mode-btn" data-case-mode="draw" title="Dessiner : tracez la case à la souris sur la page">Dessiner</button>
                  </div>
                </div>

                <!-- Bloc "Image" : bouton texte à gauche, image à droite. -->
                <div class="planche-import-case-image-box">
                  <div class="planche-import-case-image-title">Image</div>
                  <div class="planche-import-case-image-buttons">
                    <button class="planche-add-text-btn" title="Ajouter un texte libre sur la page">
                      <svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" style="display:block;">
                        <path d="M5 5 L19 5 M12 5 L12 19 M9 19 L15 19"/>
                      </svg>
                    </button>
                    <button class="planche-import-case-image-btn" title="Créer une case à partir d'une image">
                      <img src="assets/icon-case-image.svg" alt="" class="planche-import-image-icon">
                    </button>
                  </div>
                </div>
              </div>
            </div>

            <!-- Bouton "+ Une page" entre les deux tiroirs -->
            <button class="planche-add-page-btn" title="Ajouter une page">＋ Une page</button>

            <!-- Tiroir "Pages" : miniature de la page courante -->
            <div class="planche-drawer" data-drawer-id="pages-tools">
              <button class="planche-drawer-header" data-action="toggle-drawer" data-drawer-id="pages-tools" type="button">
                <span class="planche-drawer-arrow">▼</span>
                <span class="planche-drawer-title">Pages</span>
                <span class="planche-drawer-icon">📄</span>
              </button>
              <div class="planche-drawer-body">
                <div class="planche-current-page-container" id="planche-current-page-container">
                  <!-- Miniature injectée par _renderPageThumbnails -->
                </div>
              </div>
            </div>
          </div>
          <div class="planche-corner"></div>
          <div class="planche-ruler-h">
            <div class="ruler-cursor-h"></div>
          </div>
          <div class="planche-ruler-v">
            <div class="ruler-cursor-v"></div>
          </div>
          <div class="planche-viewport">
            <div class="planche-page-wrap">
              <div class="planche-page">
                <div class="planche-margins-outer"></div>
                <div class="planche-margins"></div>
                <svg class="planche-svg-layer" xmlns="http://www.w3.org/2000/svg">
                  <defs></defs>
                </svg>
                <svg class="planche-guides-layer" xmlns="http://www.w3.org/2000/svg"></svg>
              </div>
            </div>
          </div>
          <div class="planche-props">
            <div class="planche-props-content"></div>
          </div>
        </div>
      </div>
    `;

    this.viewport    = this.container.querySelector('.planche-viewport');
    this.pageWrapEl  = this.container.querySelector('.planche-page-wrap');
    this.pageEl      = this.container.querySelector('.planche-page');
    this.svgLayer    = this.container.querySelector('.planche-svg-layer');
    this.guidesLayer = this.container.querySelector('.planche-guides-layer');
    this.marginsEl   = this.container.querySelector('.planche-margins');
    this.marginsOuterEl = this.container.querySelector('.planche-margins-outer');
    this.propsEl     = this.container.querySelector('.planche-props');
    this.propsContentEl = this.container.querySelector('.planche-props-content');
    // Écouteur sur le tiroir statique "Pile de cases" (colonne gauche) — une seule fois.
    // Ce tiroir N'EST PLUS dans .planche-props (il a été déplacé dans la colonne
    // de gauche, sous les miniatures), donc on cherche dans .planche-case-stack-box.


    // Handlers des tiroirs "Outils de dessin" et "Pages" (colonne gauche).
    // Attachés une seule fois ici car ce sont des tiroirs statiques,
    // présents dès le renderLayout (contrairement aux tiroirs du
    // panneau Propriétés qui sont recréés à chaque render).
    this.container.querySelectorAll('.planche-tools .planche-drawer-header').forEach(header => {
      header.addEventListener('click', () => {
        const id = header.dataset.drawerId;
        if (id) this._toggleDrawer(id);
      });
    });
    this.rulerH      = this.container.querySelector('.planche-ruler-h');
    this.rulerV      = this.container.querySelector('.planche-ruler-v');
    this.cursorH     = this.container.querySelector('.ruler-cursor-h');
    this.cursorV     = this.container.querySelector('.ruler-cursor-v');
    this.thumbnailsEl = this.container.querySelector('.planche-thumbnails');

    this.applyPageSize();

    this.pageEl.addEventListener('mousedown', (e) => {
      const target = e.target;
      const isInteractive =
        target.classList.contains('planche-case-g') ||
        target.classList.contains('planche-case-hit') ||
        target.classList.contains('planche-case-path') ||
        target.classList.contains('planche-vertex') ||
        target.classList.contains('planche-add-point-cursor') ||
        target.classList.contains('planche-handle-svg') ||
        target.classList.contains('planche-radius-dot');

      if (isInteractive) return;
      this.onPageMouseDown(e);
    });

    this.svgLayer.addEventListener('mousemove', (e) => this.onSvgMouseMove(e));
    this.svgLayer.addEventListener('mouseleave', () => this.hideAddPointCursor());

    this.svgLayer.addEventListener('mousedown', (e) => {
      if (!this.sculptMode) return;
      const cursorGroup = e.target.closest('.planche-add-point-cursor-group');
      if (!cursorGroup) return;
      e.stopPropagation();
      e.preventDefault();
      const idx = +cursorGroup.dataset.segmentIndex;
      const x = +cursorGroup.dataset.x;
      const y = +cursorGroup.dataset.y;
      this.insertVertex(idx, x, y);
      this.hideAddPointCursor();
    });

    this.viewport.addEventListener('mousemove', (e) => this.onViewportMouseMove(e));
    this.viewport.addEventListener('mouseleave', () => this.hideRulerCursors());
    this.viewport.addEventListener('scroll', () => this.drawRulers());
    this.viewport.addEventListener('wheel', (e) => this.onWheelZoom(e), { passive: false });
    
    // --- Tirage de guides depuis les règles ---
this.rulerH.addEventListener('mousedown', (e) => this._startGuideDrag(e, 'vertical'));
this.rulerV.addEventListener('mousedown', (e) => this._startGuideDrag(e, 'horizontal'));

    // Sélection multiple depuis la frise (zone grise autour de la page).
    // Permet de démarrer un rectangle de sélection depuis l'extérieur
    // de la page — pratique pour englober toute la planche d'un coup
    // sans viser précisément le fond de la page.
    //
    // Placé AVANT le listener de désélection pour pouvoir appeler
    // stopImmediatePropagation quand le mode multi-select est actif :
    // sans ça, le listener suivant appellerait selectCase(null) et
    // écraserait la sélection.
    this.viewport.addEventListener('mousedown', (e) => {
      if (!this._multiSelectMode) return;
      if (e.target.closest('.planche-page')) return; // géré par onPageMouseDown
      e.preventDefault();
      e.stopImmediatePropagation();
      const startCoords = this.eventToPageCoords(e);
      this._startRectSelection(e, startCoords.x, startCoords.y);
    });

    // Clic dans la frise (zone grise autour de la page) → désélectionne.
    // Ne s'applique que si le clic n'est pas sur la page (pageEl a son
    // propre handler pour ça).
    this.viewport.addEventListener('mousedown', (e) => {
      if (e.target.closest('.planche-page')) return;
      if (!this.selectedCaseId && !this.selectedPageTextId) return;
      this.selectCase(null);
    });

    this._resizeHandler = () => this.drawRulers();
    window.addEventListener('resize', this._resizeHandler);
  },

  // ----------------------------------------------------------
  // Page
  // ----------------------------------------------------------
applyPageSize() {
  const page = this.store.getCurrentPage();
  if (!page) return;
  const { width, height } = this.store.getPagePx();
  this.pageEl.style.width  = width + 'px';
  this.pageEl.style.height = height + 'px';
  this.svgLayer.setAttribute('viewBox', `0 0 ${width} ${height}`);
  this.svgLayer.setAttribute('width', width);
  this.svgLayer.setAttribute('height', height);

  // --- Couche des guides : viewBox étendu de 20 px de chaque côté ---
  // pour que les guides puissent "déborder" dans la zone grise.
  if (this.guidesLayer) {
    const PAD = 300;
    this.guidesLayer.setAttribute('viewBox',
      `${-PAD} ${-PAD} ${width + 2 * PAD} ${height + 2 * PAD}`);
    this.guidesLayer.style.left   = -PAD + 'px';
    this.guidesLayer.style.top    = -PAD + 'px';
    this.guidesLayer.style.width  = (width + 2 * PAD) + 'px';
    this.guidesLayer.style.height = (height + 2 * PAD) + 'px';
  }

  this._computeZoomMaxPhysique();
  this._updatePageWrapSize(width, height);
},

  // ----------------------------------------------------------
  // Wrapper (page * zoom)
  // ----------------------------------------------------------
  _updatePageWrapSize(width, height) {
    if (!this.pageWrapEl) return;
    this.pageWrapEl.style.width  = Math.ceil(width  * this.zoom) + 'px';
    this.pageWrapEl.style.height = Math.ceil(height * this.zoom) + 'px';
        this._updateViewportWidth();
  },
  
  // ----------------------------------------------------------
  // Calcule le zoom maximum "physique" : le zoom interne pour
  // lequel la page (quelle que soit sa taille réelle) tient dans
  // une boîte A4 (21×29.7 cm) à l'écran.
  // Convention CSS W3C : 1in = 96px → 1cm ≈ 37.795px.
  // Met à jour this._zoomMaxPhysique.
  // ----------------------------------------------------------
  _computeZoomMaxPhysique() {
    const page = this.store.getCurrentPage();
    if (!page) return;

    const { width: pageW, height: pageH } = this.store.getPagePx();
    const maxDimPx = Math.max(pageW, pageH);
    if (maxDimPx <= 0) return;

    const A4_LONG_CM = 29.7;
    const TARGET_LONG_PX = A4_LONG_CM * (96 / 2.54); // ≈ 1122.5 px CSS

    this._zoomMaxPhysique = TARGET_LONG_PX / maxDimPx;
    this._zoomMaxPhysique = Math.max(0.1, this._zoomMaxPhysique);
  },  
  
    // ----------------------------------------------------------
  // Ajuste la largeur MAX du viewport (via CSS var) pour que la
  // page reste à ≤ 100 px des colonnes latérales.
  // Les colonnes absorbent l'espace restant (elles "glissent"
  // vers la page grâce à la transition CSS).
  // ----------------------------------------------------------
  _updateViewportWidth() {
    const page = this.store.getCurrentPage();
    if (!page) return;
    const { width: pageW } = this.store.getPagePx();
    const pageDisplayWidth = Math.ceil(pageW * this.zoom);
    const vpDesired = pageDisplayWidth + 200;

    const body = this.container.querySelector('.planche-body');
    if (!body) return;
    const availW = body.clientWidth;
    if (availW <= 0) return;

    const minColLeft = 189;
    const minColRight = 200;
    const rulerW = 24;
    const minVP = 100;

    let colLeft, colRight, vpW;
    const minTotal = minColLeft + minColRight + rulerW + minVP;
    const totalWithDesiredVP = vpDesired + minColLeft + minColRight + rulerW;

    if (availW <= minTotal) {
      colLeft = minColLeft;
      colRight = minColRight;
      vpW = Math.max(minVP, availW - minColLeft - minColRight - rulerW);
    } else if (availW >= totalWithDesiredVP) {
      const colW = Math.floor((availW - rulerW - vpDesired) / 2);
      colLeft = Math.max(minColLeft, colW);
      colRight = Math.max(minColRight, colW);
      vpW = vpDesired;
    } else {
      colLeft = minColLeft;
      colRight = minColRight;
      vpW = availW - minColLeft - minColRight - rulerW;
    }

    // Variables CSS partagées entre topbar ET body
    const root = this.container.querySelector('.planche-root');
    if (root) {
      root.style.setProperty('--planche-col1', colLeft + 'px');
      root.style.setProperty('--planche-col2', rulerW + 'px');
      root.style.setProperty('--planche-col3', vpW + 'px');
      root.style.setProperty('--planche-col4', colRight + 'px');
    }
  },

  // ----------------------------------------------------------
  // Toolbar
  // ----------------------------------------------------------
  attachToolbarEvents() {
    const handler = (e) => {
      const btn = e.target.closest('button[data-action]');
      if (!btn) return;
      const action = btn.dataset.action;

      if (action === 'delete') { this.deleteSelected(); return; }
      if (action === 'fit') { this.fitToViewport(); return; }
      if (action === 'undo') { this.undo(); return; }
      if (action === 'redo') { this.redo(); return; }
      if (action === 'zoom-in' || action === 'zoom-out' || action === 'zoom-reset') {
        const anchor = this._getSelectionAnchorClient() || this._getViewportCenterClient();
        if (!anchor) return;
        let newZoom;
        if (action === 'zoom-in') newZoom = this.zoom * 1.2;
        else if (action === 'zoom-out') newZoom = this.zoom / 1.2;
        else newZoom = this._zoomMaxPhysique || 1;
        this._zoomWithAnchor(newZoom, anchor.x, anchor.y);
        return;
      }
    };

    // Handler générique pour la topbar (zoombar + zone droite)
    const topbar = this.container.querySelector('.planche-topbar');
    if (topbar) topbar.addEventListener('click', handler);
    const shapeTools = this.container.querySelector('.planche-topbar-center');
    if (shapeTools) {
      // Les boutons Sculpter et Texte ont été retirés de la topbar :
      // ils vivent désormais dans la colonne gauche (voir les blocs
      // .planche-add-sculpt-box et .planche-add-text-box).
      // Seuls Layouts et Preview-print restent dans la topbar.
      // Le bouton Multi-select a été déplacé dans le tiroir
      // "Sélection" de la colonne gauche → cherché globalement
      // dans this.container, plus via shapeTools.

      // Le bouton lock-all est dans .planche-topbar-right, PAS dans
      // .planche-topbar-center. On le cherche donc dans tout le
      // container, comme preview-inplace.
      const lockAllBtn = this.container.querySelector('button[data-tool="lock-all"]');
      if (lockAllBtn) {
        lockAllBtn.addEventListener('click', () => {
          const page = this.store.getCurrentPage();
          if (!page) return;
          const cases = page.cases || [];
          const texts = page.texts || [];
          if (cases.length === 0 && texts.length === 0) return;
          const allLocked = cases.every(c => c.locked) && texts.every(t => t.locked);
          this.store.update(() => {
            const p = this.store.getCurrentPage();
            if (!p) return;
            (p.cases || []).forEach(c => {
              c.locked = !allLocked;
              c.modified = true;
            });
            (p.texts || []).forEach(t => {
              t.locked = !allLocked;
            });
          });
          this.refreshSelectionUI();
          this.renderProps();
          this.render(this.store.getState());
        });
      }


      const previewInPlaceBtn = this.container.querySelector('button[data-tool="preview-inplace"]');
      if (previewInPlaceBtn) {
        previewInPlaceBtn.addEventListener('click', () => {
          this._togglePreviewInPlace();
        });
      }

      // Le bouton "multi-select" n'est plus dans la topbar (il vit
      // dans le tiroir Sélection de la colonne gauche), donc on
      // cherche dans tout le container. Le sélecteur par attribut
      // est robuste à un futur déplacement.
      const multiSelectBtn = this.container.querySelector('button[data-tool="multi-select"]');
      if (multiSelectBtn) {
        multiSelectBtn.addEventListener('click', () => {
          this._toggleMultiSelectMode();
        });
      }

      // Bouton "Sélection simple" (nouveau, dans le même tiroir).
      const simpleSelectBtn = this.container.querySelector('button[data-tool="simple-select"]');
      if (simpleSelectBtn) {
        simpleSelectBtn.addEventListener('click', () => {
          this._toggleSimpleSelectMode();
        });
      }
    }
    // Bouton "Templates" : délégation sur this.container (attachée
    // une seule fois, ici). Le bouton vit dans le panneau Propriétés
    // (renderProps), donc il est recréé à chaque render — un listener
    // direct serait perdu à la première reconstruction. La délégation
    // résout ça sans accumulation : un seul listener posé une fois,
    // qui matche le bouton quel que soit son emplacement.
    this.container.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-tool="layouts"]');
      if (!btn) return;
      e.preventDefault();
      this._openLayoutsModal();
    });
    const previewPrintBtn = this.container.querySelector('button[data-tool="preview-print"]');
    if (previewPrintBtn) {
      previewPrintBtn.addEventListener('click', () => this._openPagePreview());
    }
 
    // (Supprimé : la zoombar est intégrée à la topbar, gérée plus haut)

    const slider = this.container.querySelector('.zoom-slider');
    if (slider) {
      this._attachCustomSlider(slider, (value) => {
        const zoomMax = this._zoomMaxPhysique || 1;
        const newZoom = (value / 100) * zoomMax;
        const anchor = this._getSelectionAnchorClient() || this._getViewportCenterClient();
        if (anchor) this._zoomWithAnchor(newZoom, anchor.x, anchor.y);
        else this.setZoom(newZoom);
      });
    }
    // Boutons de forme de case (rectangle / ovale).
    // Leur comportement dépend du mode courant :
    //   - place : clic = création immédiate au centre
    //   - draw  : clic = choisit juste la forme, le tracé se fera
    //             au prochain drag sur le fond
    this.container.querySelectorAll('.planche-draw-case-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const shape = btn.dataset.addCase;
        if (this._caseMode === 'place') {
          this._addCaseAtCenter(shape);
        } else {
          this.caseShape = shape === 'ellipse' ? 'ellipse' : 'rect';
          this._updateDrawCaseBtnState();
        }
      });
    });

    // Boutons de mode "Poser" / "Dessiner"
    this.container.querySelectorAll('.planche-case-mode-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        this._setCaseMode(btn.dataset.caseMode);
      });
    });

    // Bouton "Importer une image" (colonne gauche) : crée une nouvelle
    // case à partir d'une image, indépendamment de la case sélectionnée.
    const importCaseImageBtn = this.container.querySelector('.planche-import-case-image-btn');
    if (importCaseImageBtn) {
      importCaseImageBtn.addEventListener('click', () => {
        this._openImageImportModal({ forceNewCase: true });
      });
    }

    // Bouton "Ajouter du texte" (colonne gauche) : crée un texte libre
    // centré sur la page, sélectionné, prêt à être édité via le bouton ✏️
    // qui apparaît sur sa sélection (ou directement depuis le panneau
    // Propriétés → "Outils texte" → "Éditer le texte").
    const addTextBtn = this.container.querySelector('.planche-add-text-btn');
    if (addTextBtn) {
      addTextBtn.addEventListener('click', () => {
        this._createPageText();
      });
    }

    // (Bouton "Sculpter" déplacé dans le panneau Propriétés, tiroir "Forme"
    //  — voir _renderProps. Le handler est attaché dynamiquement à chaque
    //  render du panneau, donc rien à faire ici.)

    // Bouton "Ajouter une page" (déplacé depuis le bandeau noir)
    const addPageBtn = this.container.querySelector('.planche-add-page-btn');
    if (addPageBtn) {
      addPageBtn.addEventListener('click', async () => {
        try {
          const P = (await import('../core/persistence.js')).Persistence;
          const newPageId = await P.createPage();
          if (newPageId && window.__refreshProjectIndicator) {
            await window.__refreshProjectIndicator();
          }
          if (newPageId) {
            this._openLayoutsModal();
          }
        } catch (err) {
          console.error('[planche] erreur création page', err);
        }
      });
    }

    // Bouton "Dupliquer la case" (dans le tiroir Actions).
    // Délégation : attaché une seule fois à propsContentEl (stable),
    // le tiroir étant recréé à chaque renderProps. Un listener
    // direct sur le bouton serait perdu à la première reconstruction.
    if (this.propsContentEl && !this._duplicateListenerAttached) {
      this._duplicateListenerAttached = true;
      this.propsContentEl.addEventListener('click', (e) => {
        const btn = e.target.closest('#prop-duplicate-case');
        if (!btn) return;
        e.preventDefault();
        this._duplicateSelectedCase();
      });
    }
  },

  // ----------------------------------------------------------
  // Clavier
  // ----------------------------------------------------------
  attachKeyboardEvents() {
    this._keyHandler = (e) => {
      if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.tagName === 'SELECT') return;
      if (e.target.isContentEditable) return;


      // N'agit que si l'onglet Planche est actif
      const plancheTab = document.querySelector('.tab-btn[data-space="planche"]');
      if (!plancheTab || !plancheTab.classList.contains('active')) return;

      // --------------------------------------------------------
      // Raccourcis undo/redo
      //   Ctrl+Z / Cmd+Z           → annuler
      //   Ctrl+Y / Cmd+Y           → refaire
      //   Ctrl+Shift+Z / Cmd+Shift+Z → refaire (variante Mac)
      // --------------------------------------------------------
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && (e.key === 'z' || e.key === 'Z')) {
        e.preventDefault();
        this.undo();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'z' || e.key === 'Z')) {
        e.preventDefault();
        this.redo();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && (e.key === 'y' || e.key === 'Y')) {
        e.preventDefault();
        this.redo();
        return;
      }

      // Ctrl+D / Cmd+D : dupliquer la case (ou la multi-sélection).
      // preventDefault() est indispensable : sans ça, le navigateur
      // déclencherait son dialogue natif "Ajouter aux favoris".
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && (e.key === 'd' || e.key === 'D')) {
        e.preventDefault();
        this._duplicateSelectedCase();
        return;
      }

      // --------------------------------------------------------
      // Flèches : déplacer la case (ou le texte) sélectionné(e)
      // --------------------------------------------------------
      // - Flèche seule        : 10 px
      // - Maj + Flèche        : 50 px (rapide)
      // - Alt + Flèche        :  1 px (fin)
      // --------------------------------------------------------
      const FLECHES = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'];
      if (FLECHES.includes(e.key)) {
        // On ne déplace pas si on est en mode multi-sélection (ambigu)
        if (this._multiSelectMode) return;

        // On n'agit que si quelque chose est sélectionné
        const hasCaseSel = !!this.selectedCaseId;
        const hasTextSel = !!this.selectedPageTextId;
        if (!hasCaseSel && !hasTextSel) return;

        // Bloque le déplacement si la case est verrouillée
        if (hasCaseSel) {
          const c = this.store.getCase(this.selectedCaseId);
          if (c && c.locked) return;
        }
        if (hasTextSel) {
          const page = this.store.getCurrentPage();
          const t = page && (page.texts || []).find(x => x.id === this.selectedPageTextId);
          if (t && t.locked) return;
        }

        e.preventDefault();

        // Détermine le pas
        let step = 10;
        if (e.altKey) step = 1;
        else if (e.shiftKey) step = 50;

        // Détermine le delta
        let dx = 0, dy = 0;
        if (e.key === 'ArrowUp')    dy = -step;
        if (e.key === 'ArrowDown')  dy = step;
        if (e.key === 'ArrowLeft')  dx = -step;
        if (e.key === 'ArrowRight') dx = step;

        // Applique le déplacement
        this._moveSelectionBy(dx, dy);
        return;
      }

      if (e.key === 'Delete' || e.key === 'Backspace') {
        if (this._multiSelectMode && this._multiSelection.size > 0) {
          e.preventDefault();
          this._deleteMultiSelection();
          return;
        }
        if (this.selectedPageTextId) {
          e.preventDefault();
          this._deletePageText(this.selectedPageTextId);
          return;
        }
        if (this.selectedCaseId) {
          e.preventDefault();
          this.deleteSelected();
        }
      }
      if (e.key === 'Escape') {
        if (this._multiSelectMode) {
          this._multiSelection.clear();
          this.refreshSelectionUI();
          this.renderProps();
          this.render(this.store.getState());
        } else if (this._simpleSelectMode) {
          // En mode sélection simple, Échap sort du mode. Sans ça,
          // le seul moyen de sortir serait de re-cliquer sur le
          // bouton du tiroir.
          this._simpleSelectMode = false;
          this._updateSimpleSelectBtnState();
          this.render(this.store.getState());
        } else if (this._caseMode === 'draw') {
          // En mode Dessiner, Échap ramène au mode Poser (plus
          // sûr : évite de continuer à tracer des cases par
          // accident).
          this._setCaseMode('place');
        } else {
          this.selectCase(null);
        }
      }
    };
    window.addEventListener('keydown', this._keyHandler);
  },

  // ----------------------------------------------------------
  // Coordonnées souris → page
  // ----------------------------------------------------------
  eventToPageCoords(e) {
    const rect = this.pageEl.getBoundingClientRect();
    return {
      x: (e.clientX - rect.left) / this.zoom,
      y: (e.clientY - rect.top)  / this.zoom
    };
  },

  // ----------------------------------------------------------
  // Règles
  // ----------------------------------------------------------
  onViewportMouseMove(e) {
    const { x, y } = this.eventToPageCoords(e);
    const { width, height } = this.store.getPagePx();
    const inside = x >= 0 && y >= 0 && x <= width && y <= height;
    if (!inside) { this.hideRulerCursors(); return; }

    const rx = this.pageWrapEl.offsetLeft - this.viewport.scrollLeft + x * this.zoom;
    const ry = this.pageWrapEl.offsetTop  - this.viewport.scrollTop  + y * this.zoom;

    this.cursorH.style.display = 'block';
    this.cursorH.style.left = rx + 'px';

    this.cursorV.style.display = 'block';
    this.cursorV.style.top = ry + 'px';
  },

  hideRulerCursors() {
    this.cursorH.style.display = 'none';
    this.cursorV.style.display = 'none';
  },

  drawRulers() {
    const zoom = this.zoom;
    const pxPerCm = this.store.cmToPx(1) * zoom;
    const minorCm = 0.5, midCm = 1, majorCm = 5;

    // Position réelle de la page par rapport au viewport
    const vpRect = this.viewport.getBoundingClientRect();
    const pageRect = this.pageEl.getBoundingClientRect();
    const originX = pageRect.left - vpRect.left - this.viewport.clientLeft;
    const originY = pageRect.top  - vpRect.top  - this.viewport.clientTop;

    this.rulerH.querySelectorAll('.ruler-tick, .ruler-label').forEach(n => n.remove());
    const hW = this.rulerH.clientWidth;
    const currentPage = this.store.getCurrentPage();
    if (!currentPage) return;
    for (let cm = 0; cm <= currentPage.widthCm + 0.001; cm += minorCm) {
      const px = originX + cm * pxPerCm;
      if (px < 0 || px > hW) continue;
      const isMajor = Math.abs(cm % majorCm) < 0.001;
      const isMid   = Math.abs(cm % midCm) < 0.001;
      const tick = document.createElement('div');
      tick.className = 'ruler-tick ' + (isMajor ? 'major' : (isMid ? 'mid' : 'minor'));
      tick.style.left = px + 'px';
      this.rulerH.appendChild(tick);
      if (isMajor) {
        const label = document.createElement('div');
        label.className = 'ruler-label';
        label.style.left = px + 'px';
        label.textContent = Math.round(cm);
        this.rulerH.appendChild(label);
      }
    }

    this.rulerV.querySelectorAll('.ruler-tick, .ruler-label').forEach(n => n.remove());
    const vH = this.rulerV.clientHeight;
    if (!currentPage) return;
    for (let cm = 0; cm <= currentPage.heightCm + 0.001; cm += minorCm) {
      const py = originY + cm * pxPerCm;
      if (py < 0 || py > vH) continue;
      const isMajor = Math.abs(cm % majorCm) < 0.001;
      const isMid   = Math.abs(cm % midCm) < 0.001;
      const tick = document.createElement('div');
      tick.className = 'ruler-tick ' + (isMajor ? 'major' : (isMid ? 'mid' : 'minor'));
      tick.style.top = py + 'px';
      this.rulerV.appendChild(tick);
      if (isMajor) {
        const label = document.createElement('div');
        label.className = 'ruler-label';
        label.style.top = py + 'px';
        label.textContent = Math.round(cm);
        this.rulerV.appendChild(label);
      }
    }
  },

  // ----------------------------------------------------------
  // Clic sur le fond de la page → nouvelle case (drag)
  // ----------------------------------------------------------
  onPageMouseDown(e) {
    // En mode multi-select : drag sur le fond = rectangle de sélection.
    // (Et on ne désélectionne PAS la sélection en cours.)
    if (this._multiSelectMode) {
      const startCoords = this.eventToPageCoords(e);
      this._startRectSelection(e, startCoords.x, startCoords.y);
      return;
    }

    // Mode "sélection simple" : un clic sur le FOND ne dessine pas de
    // case, il se contente de désélectionner. Le clic sur une CASE
    // existante continue de fonctionner normalement (ce chemin passe
    // par onCaseMouseDown, pas ici).
    if (this._simpleSelectMode) {
      this.selectCase(null);
      return;
    }

    if (this.sculptMode) {
      this.sculptMode = false;
    }
    this.selectCase(null);

    // Mode Poser : un drag sur le fond ne dessine PAS de case.
    // Le clic simple désélectionne via selectCase(null) ci-dessus,
    // puis on sort sans rien tracer.
    if (this._caseMode === 'place') {
      return;
    }

    // Même précaution que dans onCaseMouseDown : empêche le
    // navigateur de démarrer une sélection de texte / un drag
    // natif au clic-glissé sur le fond de la page.
    e.preventDefault();

    const startCoords = this.eventToPageCoords(e);
    this.startDrawCase(e, startCoords.x, startCoords.y);
  },

  // ----------------------------------------------------------
  // Tracé d'un rectangle de sélection multiple.
  // Au relâchement : toutes les cases qui intersectent le rectangle
  // sont ajoutées au Set _multiSelection (ajout progressif, cf. Q1a).
  // ----------------------------------------------------------
  _startRectSelection(e, startX, startY) {
    const preview = document.createElementNS(SVG_NS, 'rect');
    preview.setAttribute('fill', 'rgba(59, 130, 246, 0.12)');
    preview.setAttribute('stroke', '#3b82f6');
    preview.setAttribute('stroke-dasharray', '4 3');
    preview.setAttribute('stroke-width', '1');
    // Le rectangle est dessiné dans le calque des guides, qui a
    // un viewBox étendu de 300px autour de la page. Sans ça, le
    // preview serait clippé aux bords de la page par le viewBox
    // du svgLayer, et la partie de la sélection hors page serait
    // invisible (problématique quand on démarre le drag depuis
    // la zone grise, ou quand on la traverse).
    preview.style.pointerEvents = 'none';
    if (this.guidesLayer) {
      this.guidesLayer.appendChild(preview);
    } else {
      // Fallback : si le guidesLayer n'existe pas, on retombe
      // sur le svgLayer (comportement ancien, clippé).
      this.svgLayer.appendChild(preview);
    }

    const onMove = (ev) => {
      const { x, y } = this.eventToPageCoords(ev);
      const nx = Math.min(startX, x);
      const ny = Math.min(startY, y);
      const nw = Math.abs(x - startX);
      const nh = Math.abs(y - startY);
      preview.setAttribute('x', nx);
      preview.setAttribute('y', ny);
      preview.setAttribute('width', nw);
      preview.setAttribute('height', nh);
    };

    const onUp = (ev) => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);

      const { x, y } = this.eventToPageCoords(ev);
      const rx1 = Math.min(startX, x);
      const ry1 = Math.min(startY, y);
      const rx2 = Math.max(startX, x);
      const ry2 = Math.max(startY, y);
      preview.remove();

      // Rectangle trop petit = c'était un simple clic sur le fond
      // (pas un drag de sélection). Dans ce cas :
      //   - si au moins une case est déjà sélectionnée, on vide la
      //     sélection multiple ET on sort du mode multi-select
      //     (comportement demandé : clic hors des cases = désélection)
      //   - sinon, on ne fait rien (le clic a juste raté une case)
      if ((rx2 - rx1) < 5 || (ry2 - ry1) < 5) {
        if (this._multiSelectMode && this._multiSelection.size > 0) {
          this._multiSelectMode = false;
          this._multiSelection.clear();
          this._updateMultiSelectBtnState();
          this.refreshSelectionUI();
          this.renderProps();
          this.render(this.store.getState());
        }
        return;
      }

      // Rectangle assez grand : sélection par intersection AABB
      // (cx1 < rx2 && cx2 > rx1 && cy1 < ry2 && cy2 > ry1).
      const page = this.store.getCurrentPage();
      if (!page) return;
      let added = 0;
      for (const c of (page.cases || [])) {
        const cx1 = c.x;
        const cy1 = c.y;
        const cx2 = c.x + c.w;
        const cy2 = c.y + c.h;
        if (cx1 < rx2 && cx2 > rx1 && cy1 < ry2 && cy2 > ry1) {
          this._multiSelection.add(c.id);
          added++;
        }
      }

      // Si le rectangle n'a rien touché du tout, on considère que
      // l'utilisateur a "cliqué à côté" → même comportement que le
      // clic simple : on sort du mode multi si des cases étaient
      // sélectionnées avant.
      if (added === 0 && this._multiSelection.size > 0) {
        this._multiSelectMode = false;
        this._multiSelection.clear();
        this._updateMultiSelectBtnState();
        this.refreshSelectionUI();
        this.renderProps();
        this.render(this.store.getState());
        return;
      }

      this.refreshSelectionUI();
      this.renderProps();
      this.render(this.store.getState());
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  },


  // ----------------------------------------------------------
  // Dessin d'une case (drag)
  // ----------------------------------------------------------
  startDrawCase(e, startX, startY) {
    const preview = document.createElementNS(SVG_NS, this.caseShape === 'ellipse' ? 'ellipse' : 'rect');
    preview.setAttribute('fill', 'rgba(59, 130, 246, 0.15)');
    preview.setAttribute('stroke', '#3b82f6');
    preview.setAttribute('stroke-dasharray', '4 3');
    preview.setAttribute('stroke-width', '1');
    preview.style.pointerEvents = 'none';
    this.svgLayer.appendChild(preview);

    const computeRect = (x, y, shift) => {
      let dx = x - startX;
      let dy = y - startY;
      if (shift) {
        const side = Math.max(Math.abs(dx), Math.abs(dy));
        dx = Math.sign(dx || 1) * side;
        dy = Math.sign(dy || 1) * side;
      }
      const nx = Math.min(startX, startX + dx);
      const ny = Math.min(startY, startY + dy);
      const nw = Math.abs(dx);
      const nh = Math.abs(dy);
      return { nx, ny, nw, nh };
    };

    const onMove = (ev) => {
      const { x, y } = this.eventToPageCoords(ev);
      const { nx, ny, nw, nh } = computeRect(x, y, ev.shiftKey);
      if (this.caseShape === 'ellipse') {
        preview.setAttribute('cx', nx + nw / 2);
        preview.setAttribute('cy', ny + nh / 2);
        preview.setAttribute('rx', nw / 2);
        preview.setAttribute('ry', nh / 2);
      } else {
        preview.setAttribute('x', nx);
        preview.setAttribute('y', ny);
        preview.setAttribute('width', nw);
        preview.setAttribute('height', nh);
      }
    };

    const onUp = (ev) => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      preview.remove();

      const { x, y } = this.eventToPageCoords(ev);
      const { nx, ny, nw, nh } = computeRect(x, y, ev.shiftKey);
      if (nw < 20 || nh < 20) return;

      this.createCase({ x: nx, y: ny, w: nw, h: nh });
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  },

  // ----------------------------------------------------------
  // Création
  // ----------------------------------------------------------
  createCase({ x, y, w, h }) {
    const c = {
      id: crypto.randomUUID(),
      x: Math.round(x), y: Math.round(y),
      w: Math.round(w), h: Math.round(h),
      zIndex: (this.store.getCurrentPage()?.cases.length || 0) + 1,
      shape: this.caseShape === 'ellipse' ? { type: 'ellipse' } : { type: 'rect', smoothness: 0 },
      stroke: { ...DEFAULT_STROKE },
      layers: [], thumbnail: null, modified: true
    };
    this.store.update(() => {
      const p = this.store.getCurrentPage();
      if (p) p.cases.push(c);
    });
    this.selectCase(c.id);
  },

  // Ajoute une case au centre de la page courante, avec des dimensions
  // par défaut raisonnables et un léger décalage en cascade pour éviter
  // que plusieurs ajouts se superposent exactement.
  // Utilisé par les boutons "Dessiner des cases" (colonne gauche).
  //
  // Le choix du bouton est CONSERVÉ : le prochain tracé sur le fond
  // utilisera la même forme. L'état visuel des boutons est mis à jour.
  _addCaseAtCenter(shape = 'rect') {
    const page = this.store.getCurrentPage();
    if (!page) return;
    const { width: pageW, height: pageH } = this.store.getPagePx();

    // Dimensions par défaut :
    // - Rectangle : 50% de large, 30% de haut (ratio paysage, type planche BD)
    // - Ovale    : cercle parfait (diamètre = 40% du plus petit côté de la page)
    let w, h;
    if (shape === 'ellipse') {
      // Vrai cercle : même diamètre en largeur et en hauteur.
      // Sur une page portrait A4, 40% de 21 cm = 8.4 cm de diamètre.
      const diameter = Math.round(Math.min(pageW, pageH) * 0.40);
      w = diameter;
      h = diameter;
    } else {
      w = Math.round(pageW * 0.50);
      h = Math.round(pageH * 0.30);
    }

    // Cascade : chaque nouvelle case est légèrement décalée pour que
    // les ajouts successifs ne se cachent pas l'un l'autre.
    const count = page.cases?.length || 0;
    const offset = (count % 5) * 20;

    const x = Math.round((pageW - w) / 2) + offset;
    const y = Math.round((pageH - h) / 2) + offset;

    // Le choix est CONSERVÉ (pas de restauration) : l'utilisateur
    // peut continuer à tracer des cases de cette forme sur le fond.
        this.caseShape = shape === 'ellipse' ? 'ellipse' : 'rect';
    this.createCase({ x, y, w, h });

    // Met à jour l'état actif des boutons pour refléter le choix
    this._updateDrawCaseBtnState();
  },

  // ----------------------------------------------------------
  // Duplique la case sélectionnée (ou toutes les cases en
  // multi-sélection) avec un décalage de +20 px pour qu'elle
  // soit visible, et un zIndex au-dessus de toutes les autres.
  //
  // Deep copy via JSON.parse(JSON.stringify()) : copie TOUS les
  // champs automatiquement, y compris ceux ajoutés plus tard.
  // On régénère uniquement les IDs (case, layers, objets) pour
  // éviter toute collision. On NE touche PAS aux assetId (les
  // copies partagent le même asset de la bibliothèque).
  // ----------------------------------------------------------
  _duplicateSelectedCase() {
    const page = this.store.getCurrentPage();
    if (!page) return;

    // Détermine la liste des cases à dupliquer : multi-sélection
    // si active et non vide, sinon la case sélectionnée simple.
    let sourceIds = [];
    if (this._multiSelectMode && this._multiSelection.size > 0) {
      sourceIds = Array.from(this._multiSelection);
    } else if (this.selectedCaseId) {
      sourceIds = [this.selectedCaseId];
    }
    if (sourceIds.length === 0) return;

    // Filtre les cases verrouillées : on ne duplique pas une case
    // verrouillée (respect du verrou, comme pour Sculpter).
    const casesToDup = sourceIds
      .map(id => (page.cases || []).find(cc => cc.id === id))
      .filter(c => c && !c.locked);
    if (casesToDup.length === 0) return;

    // zIndex de départ : max existant + 1. On incrémente pour
    // chaque case dupliquée (sinon toutes auraient le même).
    let nextZ = (page.cases || []).reduce(
      (max, c) => Math.max(max, typeof c.zIndex === 'number' ? c.zIndex : 0),
      0
    ) + 1;

    // Petit décalage visuel : +20px en X et Y, suffisant pour
    // voir la copie, assez peu pour rester "à côté" de l'original.
    const OFFSET = 20;

    // Push d'historique UNE seule fois pour toute l'opération :
    // un seul Ctrl+Z annulera toutes les duplications.
    this._pushHistory();

    const newIds = [];
    this.store.update(() => {
      const p = this.store.getCurrentPage();
      if (!p) return;

      for (const src of casesToDup) {
        // Deep copy : clone tous les champs, y compris ceux qui
        // ne sont pas explicitement listés dans la définition
        // d'une case (robustesse pour l'avenir).
        const clone = JSON.parse(JSON.stringify(src));

        // Régénère les IDs (case + layers + objets)
        clone.id = crypto.randomUUID();
        for (const layer of clone.layers || []) {
          layer.id = crypto.randomUUID();
          for (const obj of layer.objects || []) {
            obj.id = crypto.randomUUID();
            // Note : on NE touche PAS à obj.assetId (les copies
            // partagent le même asset — comportement voulu).
          }
        }

        // Position, zIndex, flag de modification
        clone.x = Math.round(src.x + OFFSET);
        clone.y = Math.round(src.y + OFFSET);
        clone.zIndex = nextZ++;
        clone.modified = true;

        // Le thumbnail est copié tel quel. Si c'est un aperçu
        // dépendant de la position, il sera légèrement obsolète
        // mais se régénérera au prochain render. Pas critique.

        p.cases.push(clone);
        newIds.push(clone.id);
      }
    });

    // Sélectionne la dernière copie (la plus récente visuellement)
    if (newIds.length > 0) {
      // Sort du mode multi-sélection si actif
      if (this._multiSelectMode) {
        this._multiSelectMode = false;
        this._multiSelection.clear();
        this._updateMultiSelectBtnState();
      }
      this.selectCase(newIds[newIds.length - 1]);
    }

    this.showToast(
      newIds.length > 1
        ? `${newIds.length} cases dupliquées`
        : 'Case dupliquée',
      1500
    );
  },
  
  // ----------------------------------------------------------
  // Bascule le mode de création de case : 'place' ou 'draw'.
  // ----------------------------------------------------------
  _setCaseMode(mode) {
    if (mode !== 'place' && mode !== 'draw') return;
    if (this._caseMode === mode) return; // déjà dans ce mode
    this._caseMode = mode;

    // Sortie des autres modes interactifs : sans ça, l'utilisateur
    // pourrait avoir un curseur "sélection simple" actif en même
    // temps que "mode dessiner", et le clic sur le fond deviendrait
    // ambigu.
    if (mode === 'draw') {
      if (this._multiSelectMode) {
        this._multiSelectMode = false;
        this._multiSelection.clear();
        this._updateMultiSelectBtnState();
      }
      if (this._simpleSelectMode) {
        this._simpleSelectMode = false;
        this._updateSimpleSelectBtnState();
      }
    }

    this._updateCaseModeBtnsState();
    this._updateDrawCaseBtnState();
    this.refreshSelectionUI();
    this.render(this.store.getState());
  },

  // ----------------------------------------------------------
  // Met à jour l'état visuel des boutons Poser / Dessiner.
  // ----------------------------------------------------------
  _updateCaseModeBtnsState() {
    this.container.querySelectorAll('.planche-case-mode-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.caseMode === this._caseMode);
    });
  },  
  
  // ----------------------------------------------------------
  // Gestion clic/drag sur un texte de page (déplacement).
  // ----------------------------------------------------------


  // ----------------------------------------------------------
  // Sélection
  // ----------------------------------------------------------
  // ----------------------------------------------------------
  // Sélection d'un texte libre au niveau page.
  // ----------------------------------------------------------

  selectCase(id) {
    // Chaque nouvelle sélection repart en mode resize normal.
    this._contentResizeMode = false;
    // Si on est en mode multi-select et qu'on sélectionne une case
    // précisément, on sort du mode multi (sélection simple).
    if (this._multiSelectMode && id) {
      this._multiSelectMode = false;
      this._multiSelection.clear();
      this._updateMultiSelectBtnState();
    }
    if (this.selectedPageTextId) {
      this.selectedPageTextId = null;
    }
    this.selectedCaseId = id;
    this.sculptMode = false;
    this.store.update(s => { s.ui.activeCaseId = id; });
    this.refreshSelectionUI();
    this.renderProps();
    // Signale le changement de sélection à app.js (pour activer l'onglet Case)
    this.eventBus.emit('case:selection-changed', { caseId: id });

    // Signale à app.js si la case sélectionnée contient au moins
    // une image (pour faire briller l'onglet Retouche dans la nav).
    let imageAssetId = null;
    if (id) {
      const c = this.store.getCase(id);
      if (c) {
        const imgs = this._getCaseImages(c);
        if (imgs.length > 0) imageAssetId = imgs[0].assetId;
      }
    }
    this.eventBus.emit('image-selected', { assetId: imageAssetId });
  },

  refreshSelectionUI() {
    // Met à jour l'état du bouton Sculpter (barre d'outils gauche)
    this._updateDeleteBtnState();
    this._updateSculptBtnState();
    this.svgLayer.querySelectorAll('.planche-case-g').forEach(g => {
      const caseId = g.dataset.caseId;
      g.classList.toggle('selected', caseId === this.selectedCaseId);
      g.classList.toggle('multi-selected', this._multiSelection.has(caseId));
    });

    // Met à jour la surbrillance dans la pile 3D (colonne gauche)
    const stackList = this.container.querySelector('.planche-case-stack-list');
    if (stackList) {
      stackList.querySelectorAll('.planche-case-stack-card').forEach(card => {
        card.classList.toggle('active', card.dataset.caseId === this.selectedCaseId);
      });
    }

       this.svgLayer.querySelectorAll(
      '.planche-handles-group, .planche-vertices-group, .planche-add-point-cursor-group, .planche-page-text-selection'
    ).forEach(g => g.remove());

    // En mode multi-select : pas de poignées de resize
    // (on est en mode rectangle de sélection, pas d'édition de case unique)
    if (this._multiSelectMode) return;

    // Texte libre sélectionné → cadre + poignées + bouton ✏️
    if (this.selectedPageTextId) {
      const page = this.store.getCurrentPage();
      const t = page && (page.texts || []).find(x => x.id === this.selectedPageTextId);
      if (t) this._renderPageTextSelection(t);
      return;
    }

    if (!this.selectedCaseId) return;
    const c = this.store.getCase(this.selectedCaseId);
    if (!c) return;
    const g = this.svgLayer.querySelector(`.planche-case-g[data-case-id="${c.id}"]`);
    if (!g) return;

    if (this.sculptMode) {
      const group = document.createElementNS(SVG_NS, 'g');
      group.setAttribute('class', 'planche-vertices-group');

      const pts = this.getCasePolygonPoints(c);

      pts.forEach((p, i) => {
        const dot = document.createElementNS(SVG_NS, 'circle');
        dot.setAttribute('class', 'planche-vertex');
        dot.setAttribute('cx', p.x);
        dot.setAttribute('cy', p.y);
        dot.setAttribute('r', 7 / this.zoom);
        dot.dataset.vertexIndex = i;
        dot.addEventListener('mousedown', (e) => {
          e.stopPropagation();
          e.preventDefault();
          this.startVertexDrag(e, i);
        });
        dot.addEventListener('contextmenu', (e) => {
          e.preventDefault();
          e.stopPropagation();
          this.hideAddPointCursor();
          this.removeVertex(i);
        });
        group.appendChild(dot);
      });

      this.svgLayer.appendChild(group);
      return;
    }

    const handles = [
      { pos: 'nw', x: c.x,           y: c.y },
      { pos: 'ne', x: c.x + c.w,     y: c.y },
      { pos: 'sw', x: c.x,           y: c.y + c.h },
      { pos: 'se', x: c.x + c.w,     y: c.y + c.h },
      { pos: 'n',  x: c.x + c.w / 2, y: c.y },
      { pos: 's',  x: c.x + c.w / 2, y: c.y + c.h },
      { pos: 'w',  x: c.x,           y: c.y + c.h / 2 },
      { pos: 'e',  x: c.x + c.w,     y: c.y + c.h / 2 }
    ];

    const group = document.createElementNS(SVG_NS, 'g');
    group.setAttribute('class', 'planche-handles-group');

    // Poignées de resize : masquées si la case est verrouillée.
    if (!c.locked) {
      handles.forEach(h => {
        const r = document.createElementNS(SVG_NS, 'rect');
        const extraClass = this._contentResizeMode ? ' content-mode' : '';
        r.setAttribute('class', 'planche-handle-svg' + extraClass);
        r.setAttribute('data-handle', h.pos);
        const size = 14 / this.zoom;
        r.setAttribute('x', h.x - size / 2);
        r.setAttribute('y', h.y - size / 2);
        r.setAttribute('width', size);
        r.setAttribute('height', size);
        r.setAttribute('rx', 1 / this.zoom);
        r.addEventListener('mousedown', (e) => {
          e.stopPropagation();
          e.preventDefault();
          this.startResize(e, h.pos);
        });
        group.appendChild(r);
      });
    }

    if (!c.locked && (!c.shape || c.shape.type === 'rect')) {
      const radius = c.stroke?.radius || 0;
      const size = 12 / this.zoom;
      const cx = c.x + c.w;

      // Décalage visuel de 15 px sous le coin haut-droit, constant à
      // l'écran (donc divisé par le zoom pour rester stable quand on zoome).
      // Sans ce décalage, le point d'arrondi était collé au coin quand
      // radius = 0, ce qui le rendait difficile à saisir.
      const yOffset = 15 / this.zoom;

      // Clamp : on ne laisse pas le point dépasser le bas de la case
      // (utile pour les petites cases ou les grands rayons).
      const cyRaw = c.y + radius + yOffset;
      const cy = Math.min(cyRaw, c.y + c.h - size / 2);

      const dot = document.createElementNS(SVG_NS, 'circle');
      dot.setAttribute('class', 'planche-radius-dot');
      dot.setAttribute('cx', cx);
      dot.setAttribute('cy', cy);
      dot.setAttribute('r', size / 2);
      dot.addEventListener('mousedown', (e) => {
        e.stopPropagation();
        e.preventDefault();
        this.startRadiusDrag(e);
      });
      group.appendChild(dot);
    }
    if (!c.locked && c.shape?.type === 'ellipse') {
      const cx = c.x + c.w / 2;
      const cy = c.y + c.h / 2;
      const rx = c.w / 2;
      const ry = c.h / 2;
      // Angle par défaut : 45° (bas-droit) pour ne pas se superposer
      // à la poignée de resize "s" (milieu bas).
      const endAngle = c.arc?.endAngle ?? 45;
      const endRad = (endAngle * Math.PI) / 180;
      const endHx = cx + Math.cos(endRad) * rx;
      const endHy = cy + Math.sin(endRad) * ry;

      const endHandle = document.createElementNS(SVG_NS, 'circle');
      endHandle.setAttribute('class', 'planche-arc-handle-end');
      endHandle.setAttribute('cx', endHx);
      endHandle.setAttribute('cy', endHy);
      endHandle.setAttribute('r', 8 / this.zoom);
      endHandle.setAttribute('fill', '#f59e0b');
      endHandle.setAttribute('stroke', '#ffffff');
      endHandle.setAttribute('stroke-width', '1.5');
      endHandle.style.pointerEvents = 'all';
      endHandle.style.cursor = 'pointer';
      endHandle.addEventListener('mousedown', (e) => {
        e.stopPropagation();
        e.preventDefault();
        this.startArcHandleDrag(e, 'end');
      });
      group.appendChild(endHandle);

      if (c.arc && typeof c.arc.startAngle === 'number') {
        const startRad = (c.arc.startAngle * Math.PI) / 180;
        const startHx = cx + Math.cos(startRad) * rx;
        const startHy = cy + Math.sin(startRad) * ry;

        const startHandle = document.createElementNS(SVG_NS, 'circle');
        startHandle.setAttribute('class', 'planche-arc-handle-start');
        startHandle.setAttribute('cx', startHx);
        startHandle.setAttribute('cy', startHy);
        startHandle.setAttribute('r', 8 / this.zoom);
        startHandle.setAttribute('fill', '#3b82f6');
        startHandle.setAttribute('stroke', '#ffffff');
        startHandle.setAttribute('stroke-width', '1.5');
        startHandle.style.pointerEvents = 'all';
        startHandle.style.cursor = 'pointer';
        startHandle.addEventListener('mousedown', (e) => {
          e.stopPropagation();
          e.preventDefault();
          this.startArcHandleDrag(e, 'start');
        });
        group.appendChild(startHandle);
      }
    }

           // --- Calculs partagés par les boutons flottants (Comp + Import) ---
    // Les deux boutons ont la même taille et la même position X.
    // Leur taille s'adapte à celle de la case : 28 px max, mais
    // jamais plus de 22 % du plus petit côté de la case (pour ne pas
    // écraser une petite case à faible zoom), avec un plancher de
    // 18 px pour rester lisibles et cliquables.
    //
    // Le Math.round() évite les tailles fractionnaires qui produiraient
    // des bords flous (antialiasing). On perd un peu de fluidité absolue
    // (marches de 1 px) mais c'est invisible pendant un zoom continu.
    //
    // L'alignement se fait sur le COIN HAUT-GAUCHE du bouton (et non son
    // centre) : c'est la seule façon de garantir des bords nets quelle
    // que soit la parité de btnScreen.
    const zoom = this.zoom;
    const caseSmallScreen = Math.min(c.w, c.h) * zoom;
    const btnScreen = Math.max(18, Math.min(26, Math.round(caseSmallScreen * 0.22)));
    // Marge intérieure : éloigne les boutons du bord de la case.
    // C'est un entier (8 px écran) pour conserver l'alignement
    // pixel-perfect malgré l'ajout.
    const btnMarginScreen = 8;
    const btnTopLeftScreenX = Math.round(c.x * zoom) + btnMarginScreen;
    const btnTopLeftScreenY = Math.round(c.y * zoom) + btnMarginScreen;
    const btnSize = btnScreen / zoom;
    const btnGapScreen = 4;
    // Opacité globale des deux boutons : légèrement atténués pour
    // qu'ils ne dominent pas le contenu de la case.
    const btnOpacity = 0.7;

    // --- Bouton "Ouvrir dans Comp" (coin haut-gauche de la case) ---
    // Symétrique au bouton cadenas (coin bas-gauche).
    {
      const bx = (btnTopLeftScreenX + btnScreen / 2) / zoom;
      const by = (btnTopLeftScreenY + btnScreen / 2) / zoom;

      const btnGroup = document.createElementNS(SVG_NS, 'g');
      btnGroup.setAttribute('class', 'planche-open-comp-btn');
      btnGroup.setAttribute('transform', `translate(${bx} ${by})`);
      btnGroup.setAttribute('opacity', btnOpacity);

      // Hitbox invisible plus large que le bouton visuel : sur les
      // petites cases, le bouton tombe à 18px screen, ce qui est
      // petit pour cliquer précisément. On agrandit la zone
      // cliquable à 36px screen minimum (2x la taille visuelle)
      // sans changer l'apparence. La hitbox est ajoutée AVANT le
      // rect visible pour ne pas masquer le bouton, mais elle capte
      // les clics dans un rayon plus large.
      const hitScreen = Math.max(36, btnScreen * 2);
      const hitSize = hitScreen / zoom;
      const hit = document.createElementNS(SVG_NS, 'rect');
      hit.setAttribute('x', -hitSize / 2);
      hit.setAttribute('y', -hitSize / 2);
      hit.setAttribute('width', hitSize);
      hit.setAttribute('height', hitSize);
      hit.setAttribute('fill', 'transparent');
      hit.setAttribute('pointer-events', 'all');
      hit.style.cursor = 'pointer';
      btnGroup.appendChild(hit);

      const rect = document.createElementNS(SVG_NS, 'rect');
      rect.setAttribute('x', -btnSize / 2);
      rect.setAttribute('y', -btnSize / 2);
      rect.setAttribute('width', btnSize);
      rect.setAttribute('height', btnSize);
      rect.setAttribute('rx', 4 / zoom);
      // Fond blanc translucide : même style que le cadenas voisin
      // (bouton "Case", "Import" et "Cadenas" forment maintenant
      // un groupe visuellement homogène sur la case).
      rect.setAttribute('fill', 'rgba(255, 255, 255, 0.85)');
      rect.setAttribute('stroke', 'none');
      rect.setAttribute('pointer-events', 'none');  // ← passe à none
      btnGroup.appendChild(rect);

      // Icône crayon (assets/crayon.svg) pour symboliser l'édition
      // du contenu de la case (ouverture dans Comp).
      // L'icône d'origine est probablement colorée : on la force en
      // noir pur via un filtre CSS pour ressortir sur le fond blanc.
      // (Technique identique à .comp-bub-edit-text-btn img.)
      const iconPad = 4 / zoom;
      const iconSize = btnSize - iconPad * 2;

      const img = document.createElementNS(SVG_NS, 'image');
      img.setAttribute('href', 'assets/crayon.svg');
      img.setAttributeNS('http://www.w3.org/1999/xlink', 'href', 'assets/crayon.svg');
      img.setAttribute('x', -iconSize / 2);
      img.setAttribute('y', -iconSize / 2);
      img.setAttribute('width', iconSize);
      img.setAttribute('height', iconSize);
      img.setAttribute('pointer-events', 'none');
      img.setAttribute('preserveAspectRatio', 'xMidYMid meet');
      img.style.filter = 'brightness(0)';
      btnGroup.appendChild(img);
      btnGroup.addEventListener('mousedown', (e) => {
        e.stopPropagation();
        e.preventDefault();
        this.eventBus.emit('comp:open-request', { caseId: c.id });
      });

      group.appendChild(btnGroup);
    }

    // --- Bouton "Importer une image" (sous le bouton Ouvrir dans Comp) ---
    // Ouvre la modale d'import d'images avec CETTE case comme cible.
    // Équivalent à cliquer sur 🖼 du topbar avec la case sélectionnée.
    {
      const bx = (btnTopLeftScreenX + btnScreen / 2) / zoom;
      const by = (btnTopLeftScreenY + btnScreen + btnGapScreen + btnScreen / 2) / zoom;

      const btnGroup = document.createElementNS(SVG_NS, 'g');
      btnGroup.setAttribute('class', 'planche-import-image-case-btn');
      btnGroup.setAttribute('transform', `translate(${bx} ${by})`);
      btnGroup.setAttribute('opacity', btnOpacity);

      const rect = document.createElementNS(SVG_NS, 'rect');
      rect.setAttribute('x', -btnSize / 2);
      rect.setAttribute('y', -btnSize / 2);
      rect.setAttribute('width', btnSize);
      rect.setAttribute('height', btnSize);
      rect.setAttribute('rx', 4 / zoom);
      // Même fond blanc translucide que le bouton "Ouvrir dans Comp"
      // et que le cadenas → cohérence visuelle du groupe de boutons.
      rect.setAttribute('fill', 'rgba(255, 255, 255, 0.85)');
      rect.setAttribute('stroke', 'none');
      rect.setAttribute('pointer-events', 'all');
      rect.style.cursor = 'pointer';
      btnGroup.appendChild(rect);

      // Icône icone-case-image2.svg (variante de l'icône "case image"
      // utilisée dans la colonne gauche de Planche) pour symboliser
      // l'insertion d'une image dans la case.
      // Forcée en noir par le même filtre CSS que le bouton du dessus.
      const iconPad = 4 / zoom;
      const iconSize = btnSize - iconPad * 2;

      const img = document.createElementNS(SVG_NS, 'image');
      img.setAttribute('href', 'assets/icone-case-image2.svg');
      img.setAttributeNS('http://www.w3.org/1999/xlink', 'href', 'assets/icone-case-image2.svg');
      img.setAttribute('x', -iconSize / 2);
      img.setAttribute('y', -iconSize / 2);
      img.setAttribute('width', iconSize);
      img.setAttribute('height', iconSize);
      img.setAttribute('pointer-events', 'none');
      img.setAttribute('preserveAspectRatio', 'xMidYMid meet');
      img.style.filter = 'brightness(0)';
      btnGroup.appendChild(img);

      btnGroup.addEventListener('mousedown', (e) => {
        e.stopPropagation();
        e.preventDefault();
        this._openImageImportModal({ forceTargetCaseId: c.id });
      });

      group.appendChild(btnGroup);
    }

    // --- Bouton cadenas (coin bas-gauche de la case) ---
    // Aligné avec les boutons "Case" et "Import" au-dessus (bord gauche
    // commun) et avec le bouton "Fit" à droite (bord bas commun).
    // Taille réduite à 16 px (au lieu de 18) pour rester une action
    // secondaire discrète. L'icône interne conserve sa taille
    // (12 px) : seule la marge autour diminue (3 → 2 px).
    {
      const lockScreen = 16;
      const lockSize = lockScreen / zoom;
      // Bord gauche aligné sur Case/Import, bord bas aligné sur Fit.
      // Les deux bords cibles sont déjà arrondis au pixel écran, donc
      // l'alignement pixel-perfect est garanti (lockScreen = 16 entier,
      // 16/2 = 8 entier).
      const bx = (Math.round(c.x * zoom) + btnMarginScreen + lockScreen / 2) / zoom;
      const by = (Math.round((c.y + c.h) * zoom) - btnMarginScreen - lockScreen / 2) / zoom;

      const lockGroup = document.createElementNS(SVG_NS, 'g');
      lockGroup.setAttribute('class', 'planche-lock-btn');
      lockGroup.setAttribute('transform', `translate(${bx} ${by})`);

      const rect = document.createElementNS(SVG_NS, 'rect');
      rect.setAttribute('x', -lockSize / 2);
      rect.setAttribute('y', -lockSize / 2);
      rect.setAttribute('width', lockSize);
      rect.setAttribute('height', lockSize);
      rect.setAttribute('rx', 3 / zoom);
      rect.setAttribute('fill', 'rgba(255, 255, 255, 0.85)');
      rect.setAttribute('stroke', 'none');
      rect.setAttribute('pointer-events', 'all');
      rect.style.cursor = 'pointer';
      lockGroup.appendChild(rect);

      // Icône cadenas SVG monochrome (noir), au lieu de l'emoji 🔒/🔓.
      // Le SVG est encodé en data URI pour être inséré comme <image>.
      // Le "#" de la couleur est encodé en "%23" (obligatoire en data URI).
      // Icône conservée à 12 px : la marge autour passe à 2 px
      // (16 − 2×2 = 12), plutôt que 3 px comme avec un bouton de 18.
      const lockIconSize = 12 / zoom;
      const lockSvg = c.locked
        // Cadenas fermé : anse fermée sur le corps
        ? `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="%231e1e2e" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>`
        // Cadenas ouvert : anse détachée à droite
        : `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="%231e1e2e" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 9.9-1"/></svg>`;
      const lockImg = document.createElementNS(SVG_NS, 'image');
      lockImg.setAttribute('href', 'data:image/svg+xml;utf8,' + lockSvg);
      lockImg.setAttributeNS('http://www.w3.org/1999/xlink', 'href', 'data:image/svg+xml;utf8,' + lockSvg);
      lockImg.setAttribute('x', -lockIconSize / 2);
      lockImg.setAttribute('y', -lockIconSize / 2);
      lockImg.setAttribute('width', lockIconSize);
      lockImg.setAttribute('height', lockIconSize);
      lockImg.setAttribute('pointer-events', 'none');
      lockImg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
      lockGroup.appendChild(lockImg);

      lockGroup.addEventListener('mousedown', (e) => {
        e.stopPropagation();
        e.preventDefault();
        const caseId = c.id;
        this.store.update(() => {
          const cc = this.store.getCase(caseId);
          if (cc) {
            cc.locked = !cc.locked;
            cc.modified = true;
          }
        });
        this.refreshSelectionUI();
      });

      group.appendChild(lockGroup);
    }

    // --- Bouton "Ajuster la case à l'image" (coin bas-droit) ---
    // Apparaît uniquement si la case contient exactement une image
    // non tournée et que la case n'est pas verrouillée.
    //
    // Il suit la même mécanique que les boutons "Case" et "Import" :
    //  - taille adaptative (btnScreen calculé plus haut)
    //  - fond anthracite + icône blanche
    //  - marge de 8 px (via btnMarginScreen)
    //  - opacité 0.7 (via btnOpacity)
    //  - alignement pixel-perfect, cette fois sur le coin bas-droit
    //    puisque le bouton est ancré de ce côté.
    const fitImg = this._getCaseMonoImage(c);
    if (fitImg && !c.locked && (!fitImg.rotation || Math.abs(fitImg.rotation) < 0.001)) {
      const caseRightScreen  = Math.round((c.x + c.w) * zoom);
      const caseBottomScreen = Math.round((c.y + c.h) * zoom);
      const bx = (caseRightScreen  - btnMarginScreen - btnScreen / 2) / zoom;
      const by = (caseBottomScreen - btnMarginScreen - btnScreen / 2) / zoom;

      const fitGroup = document.createElementNS(SVG_NS, 'g');
      fitGroup.setAttribute('class', 'planche-fit-btn');
      fitGroup.setAttribute('transform', `translate(${bx} ${by})`);
      fitGroup.setAttribute('opacity', btnOpacity);

      const fitRect = document.createElementNS(SVG_NS, 'rect');
      fitRect.setAttribute('x', -btnSize / 2);
      fitRect.setAttribute('y', -btnSize / 2);
      fitRect.setAttribute('width', btnSize);
      fitRect.setAttribute('height', btnSize);
      fitRect.setAttribute('rx', 4 / zoom);
      // Même fond anthracite que les autres boutons de la case.
      fitRect.setAttribute('fill', 'rgba(30, 30, 46, 0.9)');
      fitRect.setAttribute('stroke', 'none');
      fitRect.setAttribute('pointer-events', 'all');
      fitRect.style.cursor = 'pointer';
      fitGroup.appendChild(fitRect);

      // Icône SVG : 4 flèches pointant vers le centre.
      // Passée en blanc pour ressortir sur le fond anthracite.
      const iconPad = 4 / zoom;
      const iconSize = btnSize - iconPad * 2;
      const svgIcon = document.createElementNS(SVG_NS, 'svg');
      svgIcon.setAttribute('x', -iconSize / 2);
      svgIcon.setAttribute('y', -iconSize / 2);
      svgIcon.setAttribute('width', iconSize);
      svgIcon.setAttribute('height', iconSize);
      svgIcon.setAttribute('viewBox', '0 0 16 16');
      svgIcon.setAttribute('pointer-events', 'none');

      const drawArrow = (fromX, fromY, toX, toY) => {
        // fromX/Y = coin, toX/Y = pointe (près du centre)
        const p = document.createElementNS(SVG_NS, 'path');
        const dx = toX - fromX;
        const dy = toY - fromY;
        const len = Math.hypot(dx, dy) || 1;
        const ux = dx / len;
        const uy = dy / len;
        const wing = 2.5;
        const perpX = -uy;
        const perpY = ux;
        const ax1 = toX - ux * wing + perpX * wing;
        const ay1 = toY - uy * wing + perpY * wing;
        const ax2 = toX - ux * wing - perpX * wing;
        const ay2 = toY - uy * wing - perpY * wing;
        p.setAttribute('d',
          `M ${fromX} ${fromY} L ${toX} ${toY} M ${ax1} ${ay1} L ${toX} ${toY} L ${ax2} ${ay2}`);
        p.setAttribute('stroke', '#ffffff');
        p.setAttribute('stroke-width', '1.6');
        p.setAttribute('stroke-linecap', 'round');
        p.setAttribute('stroke-linejoin', 'round');
        p.setAttribute('fill', 'none');
        return p;
      };

      svgIcon.appendChild(drawArrow(2.5,  2.5,  6.5, 6.5));  // NW → centre
      svgIcon.appendChild(drawArrow(13.5, 2.5,  9.5, 6.5));  // NE → centre
      svgIcon.appendChild(drawArrow(2.5,  13.5, 6.5, 9.5));  // SW → centre
      svgIcon.appendChild(drawArrow(13.5, 13.5, 9.5, 9.5));  // SE → centre

      fitGroup.appendChild(svgIcon);

      fitGroup.addEventListener('mousedown', (e) => {
        e.stopPropagation();
        e.preventDefault();
        this._fitCaseToImage();
      });

      group.appendChild(fitGroup);
    }

    // --- Boutons de profondeur (⬆ ⬇) en haut à droite ---
    // N'apparaissent QUE si la case sélectionnée chevauche au moins
    // une autre case de la page. Sinon, ils seraient inutiles.
    const pageForOverlap = this.store.getCurrentPage();
    const otherCases = pageForOverlap ? (pageForOverlap.cases || []).filter(oc => oc.id !== c.id && !oc.hidden) : [];
    const overlaps = otherCases.some(oc => {
      // Intersection AABB (boîtes englobantes)
      return c.x < oc.x + oc.w && c.x + c.w > oc.x &&
             c.y < oc.y + oc.h && c.y + c.h > oc.y;
    });

    if (overlaps) {
      // Position X : bord droit de la case
      const caseRightScreen = Math.round((c.x + c.w) * zoom);
      const bx = (caseRightScreen - btnMarginScreen - btnScreen / 2) / zoom;

      // Position Y : premier bouton aligné avec le haut de la case
      const btnTopY = Math.round(c.y * zoom) + btnMarginScreen;
      const byUp = (btnTopY + btnScreen / 2) / zoom;
      const byDown = (btnTopY + btnScreen + btnGapScreen + btnScreen / 2) / zoom;

      // Helper pour créer un bouton
      const createMoveBtn = (by, icon, dir) => {
        const bGroup = document.createElementNS(SVG_NS, 'g');
        bGroup.setAttribute('class', `planche-case-move-btn ${dir > 0 ? 'up' : 'down'}`);
        bGroup.setAttribute('transform', `translate(${bx} ${by})`);
        bGroup.setAttribute('opacity', btnOpacity);

        const rect = document.createElementNS(SVG_NS, 'rect');
        rect.setAttribute('x', -btnSize / 2);
        rect.setAttribute('y', -btnSize / 2);
        rect.setAttribute('width', btnSize);
        rect.setAttribute('height', btnSize);
        rect.setAttribute('rx', 4 / zoom);
        rect.setAttribute('fill', 'rgba(30, 30, 46, 0.9)');
        rect.setAttribute('stroke', 'none');
        rect.setAttribute('pointer-events', 'all');
        rect.style.cursor = 'pointer';
        bGroup.appendChild(rect);

        const txt = document.createElementNS(SVG_NS, 'text');
        txt.setAttribute('x', 0);
        txt.setAttribute('y', 0);
        txt.setAttribute('text-anchor', 'middle');
        txt.setAttribute('dominant-baseline', 'central');
        txt.setAttribute('font-family', 'system-ui, sans-serif');
        txt.setAttribute('font-size', (btnSize * 0.55) + 'px');
        txt.setAttribute('font-weight', '700');
        txt.setAttribute('fill', '#ffffff');
        txt.setAttribute('pointer-events', 'none');
        txt.textContent = icon;
        bGroup.appendChild(txt);

        bGroup.addEventListener('mousedown', (e) => {
          e.stopPropagation();
          e.preventDefault();
          this._moveCaseZ(c.id, dir);
        });

        return bGroup;
      };

      // Monter (dir +1) et Descendre (dir -1)
      group.appendChild(createMoveBtn(byUp, '▲', +1));
      group.appendChild(createMoveBtn(byDown, '▼', -1));
    }

    this.svgLayer.appendChild(group);
  },
    

  // ----------------------------------------------------------
  // Redimensionnement d'un texte de page via une poignée.
  // ----------------------------------------------------------


  // ----------------------------------------------------------
  // Affiche le cadre de sélection + poignées + bouton ✏️ pour
  // un texte libre de page.
  // ----------------------------------------------------------


    // ----------------------------------------------------------
  // Édition d'un texte libre de page (contenteditable + toolbar).
  // ----------------------------------------------------------

    // ----------------------------------------------------------
  // Crée un texte libre au niveau page (hors case), centré,
  // le sélectionne et le place en édition immédiate.
  // ----------------------------------------------------------
 

  // ----------------------------------------------------------
  // Crée un texte libre au niveau page, centré, sélectionné.
  // Pas d'édition automatique : l'utilisateur clique sur ✏️.
  // ----------------------------------------------------------
  _createPageText() {
    const page = this.store.getCurrentPage();
    if (!page) return;

    const { width: pageW, height: pageH } = this.store.getPagePx();
    // Dimensions par défaut : 8 cm × 5 cm, converties en pixels
    // selon la résolution de la page courante.
    const w = Math.round(this.store.cmToPx(8));
    const h = Math.round(this.store.cmToPx(5));
    const x = Math.round((pageW - w) / 2);
    const y = Math.round((pageH - h) / 2);

    const t = {
      id: crypto.randomUUID(),
      x, y, w, h,
      rotation: 0,
      opacity: 1,
      textHtml: '',
      text: '',
      textStyle: {
        fontFamily: 'system-ui',
        fontSize: 50,
        color: '#1e1e2e',
        bold: false,
        italic: false,
        underline: false,
        align: 'center',
        lineHeight: 1.25,
        letterSpacing: 0
      }
    };

    this.selectedPageTextId = t.id;
    this.selectedCaseId = null;
    this.sculptMode = false;

    this.store.update(s => {
      const p = this.store.getCurrentPage();
      if (!p) return;
      if (!p.texts) p.texts = [];
      p.texts.push(t);
      s.ui.activeCaseId = null;
    });

    this.renderProps();
    this.eventBus.emit('case:selection-changed', { caseId: null });
  },

  // ----------------------------------------------------------
  // Sélectionne un texte libre de page.
  // ----------------------------------------------------------
  _selectPageText(id) {
    this.selectedPageTextId = id;
    this.selectedCaseId = null;
    this.sculptMode = false;
    this.store.update(s => { s.ui.activeCaseId = null; });
    this.renderProps();
    this.eventBus.emit('case:selection-changed', { caseId: null });
  },

  // ----------------------------------------------------------
  // Gestion du drag d'un texte libre (déplacement par glissement).
  // ----------------------------------------------------------
  _onPageTextMouseDown(e, textId) {
    const page = this.store.getCurrentPage();
    if (!page) return;
    const t = (page.texts || []).find(x => x.id === textId);
    if (!t) return;

    // Verrouillé : autorise la sélection mais pas le déplacement.
    if (t.locked) {
      if (this.selectedPageTextId !== textId) {
        this._selectPageText(textId);
      }
      return;
    }

    if (this.selectedPageTextId !== textId) {
      this._selectPageText(textId);
    }

    const startClientX = e.clientX;
    const startClientY = e.clientY;
    const startT = { x: t.x, y: t.y };
    let dragging = false;

    const applyToDom = () => {
      const g = this.svgLayer.querySelector(`.planche-page-text[data-page-text-id="${textId}"]`);
      if (g) {
        g.setAttribute('transform',
          `translate(${t.x} ${t.y}) translate(${t.w / 2} ${t.h / 2}) rotate(${t.rotation || 0}) translate(${-t.w / 2} ${-t.h / 2})`);
      }
      const sel = this.svgLayer.querySelector('.planche-page-text-selection');
      if (sel) {
        sel.setAttribute('transform',
          `translate(${t.x} ${t.y}) translate(${t.w / 2} ${t.h / 2}) rotate(${t.rotation || 0}) translate(${-t.w / 2} ${-t.h / 2})`);
      }
    };

    const onMove = (ev) => {
      const dist = Math.hypot(ev.clientX - startClientX, ev.clientY - startClientY);
      if (!dragging && dist > this.dragThreshold) dragging = true;
      if (!dragging) return;
      const dx = (ev.clientX - startClientX) / this.zoom;
      const dy = (ev.clientY - startClientY) / this.zoom;
      t.x = Math.round(startT.x + dx);
      t.y = Math.round(startT.y + dy);
      applyToDom();
    };

    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      if (dragging) {
        this.store.update(() => {});
        this.renderProps();
      }
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  },

  // ----------------------------------------------------------
  // Resize d'un texte libre via une poignée de coin.
  // ----------------------------------------------------------
  _startPageTextResize(e, textId, handle) {
    const page = this.store.getCurrentPage();
    if (!page) return;
    const t = (page.texts || []).find(x => x.id === textId);
    if (!t) return;

    const startClientX = e.clientX;
    const startClientY = e.clientY;
    const orig = { x: t.x, y: t.y, w: t.w, h: t.h };

    const applyToDom = () => {
      const g = this.svgLayer.querySelector(`.planche-page-text[data-page-text-id="${textId}"]`);
      if (g) {
        g.setAttribute('transform',
          `translate(${t.x} ${t.y}) translate(${t.w / 2} ${t.h / 2}) rotate(${t.rotation || 0}) translate(${-t.w / 2} ${-t.h / 2})`);
        const fo = g.querySelector('foreignObject');
        if (fo) {
          fo.setAttribute('width', t.w);
          fo.setAttribute('height', t.h);
          const wrap = fo.querySelector('div');
          if (wrap) {
            wrap.style.width = t.w + 'px';
            wrap.style.height = t.h + 'px';
          }
        }
      }
      const sel = this.svgLayer.querySelector('.planche-page-text-selection');
      if (sel) {
        sel.setAttribute('transform',
          `translate(${t.x} ${t.y}) translate(${t.w / 2} ${t.h / 2}) rotate(${t.rotation || 0}) translate(${-t.w / 2} ${-t.h / 2})`);
      }
    };

    const onMove = (ev) => {
      const dx = (ev.clientX - startClientX) / this.zoom;
      const dy = (ev.clientY - startClientY) / this.zoom;

      let nx = orig.x, ny = orig.y, nw = orig.w, nh = orig.h;
      if (handle.includes('e')) nw = Math.max(20, orig.w + dx);
      if (handle.includes('w')) { nw = Math.max(20, orig.w - dx); nx = orig.x + (orig.w - nw); }
      if (handle.includes('s')) nh = Math.max(20, orig.h + dy);
      if (handle.includes('n')) { nh = Math.max(20, orig.h - dy); ny = orig.y + (orig.h - nh); }

      t.x = Math.round(nx);
      t.y = Math.round(ny);
      t.w = Math.round(nw);
      t.h = Math.round(nh);

      applyToDom();
      this.refreshSelectionUI();
    };

    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      this.store.update(() => {});
      this.renderProps();
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  },

  // ----------------------------------------------------------
  // Affiche le cadre pointillé + 4 poignées de coin + bouton ✏️
  // pour un texte libre sélectionné.
  // ----------------------------------------------------------
  _renderPageTextSelection(t) {
    const NS = SVG_NS;
    const zoom = this.zoom;
    const group = document.createElementNS(NS, 'g');
    group.setAttribute('class', 'planche-page-text-selection');
    group.setAttribute('transform',
      `translate(${t.x} ${t.y}) translate(${t.w / 2} ${t.h / 2}) rotate(${t.rotation || 0}) translate(${-t.w / 2} ${-t.h / 2})`);

    // Cadre pointillé
    const frame = document.createElementNS(NS, 'rect');
    frame.setAttribute('x', 0);
    frame.setAttribute('y', 0);
    frame.setAttribute('width', t.w);
    frame.setAttribute('height', t.h);
    frame.setAttribute('fill', 'none');
    frame.setAttribute('stroke', '#3b82f6');
    frame.setAttribute('stroke-width', 1.5 / zoom);
    frame.setAttribute('stroke-dasharray', `${4 / zoom} ${3 / zoom}`);
    frame.setAttribute('pointer-events', 'none');
    group.appendChild(frame);

    // 4 poignées de coin : masquées si le texte est verrouillé.
    if (!t.locked) {
      const handles = [
        { pos: 'nw', cx: 0,    cy: 0 },
        { pos: 'ne', cx: t.w,  cy: 0 },
        { pos: 'sw', cx: 0,    cy: t.h },
        { pos: 'se', cx: t.w,  cy: t.h }
      ];
      const size = 12 / zoom;
      handles.forEach(h => {
        const r = document.createElementNS(NS, 'rect');
        r.setAttribute('class', 'planche-page-text-handle');
        r.setAttribute('data-handle', h.pos);
        r.setAttribute('x', h.cx - size / 2);
        r.setAttribute('y', h.cy - size / 2);
        r.setAttribute('width', size);
        r.setAttribute('height', size);
        r.setAttribute('fill', '#ffffff');
        r.setAttribute('stroke', '#3b82f6');
        r.setAttribute('stroke-width', 2 / zoom);
        r.setAttribute('pointer-events', 'all');
        r.style.cursor = (h.pos === 'nw' || h.pos === 'se') ? 'nwse-resize' : 'nesw-resize';
        r.addEventListener('mousedown', (e) => {
          e.stopPropagation();
          e.preventDefault();
          this._startPageTextResize(e, t.id, h.pos);
        });
        group.appendChild(r);
      });
    }

    // Bouton ✏️ flottant : masqué si le texte est verrouillé.
    if (!t.locked) {
      const btnGroup = document.createElementNS(NS, 'g');
      const bx = t.w / 2;
      const by = -28 / zoom;
      btnGroup.setAttribute('transform', `translate(${bx} ${by})`);

      const btnSize = 24 / zoom;
      const btnRect = document.createElementNS(NS, 'rect');
      btnRect.setAttribute('x', -btnSize / 2);
      btnRect.setAttribute('y', -btnSize / 2);
      btnRect.setAttribute('width', btnSize);
      btnRect.setAttribute('height', btnSize);
      btnRect.setAttribute('rx', 4 / zoom);
      btnRect.setAttribute('fill', '#ffffff');
      btnRect.setAttribute('stroke', '#3b82f6');
      btnRect.setAttribute('stroke-width', 2 / zoom);
      btnRect.setAttribute('pointer-events', 'all');
      btnRect.style.cursor = 'pointer';
      btnGroup.appendChild(btnRect);

      const btnTxt = document.createElementNS(NS, 'text');
      btnTxt.setAttribute('x', 0);
      btnTxt.setAttribute('y', 0);
      btnTxt.setAttribute('text-anchor', 'middle');
      btnTxt.setAttribute('dominant-baseline', 'central');
      btnTxt.setAttribute('font-family', 'system-ui, sans-serif');
      btnTxt.setAttribute('font-size', 14 / zoom);
      btnTxt.setAttribute('pointer-events', 'none');
      btnTxt.textContent = '✏️';
      btnGroup.appendChild(btnTxt);

      btnGroup.addEventListener('mousedown', (e) => {
        e.stopPropagation();
        e.preventDefault();
        this.startPageTextEdit(t.id);
      });
      group.appendChild(btnGroup);
    }

    // Bouton cadenas (coin bas-gauche, décalé pour ne pas toucher
    // la poignée SW quand déverrouillé).
    // Style et icône identiques au bouton cadenas des cases :
    // fond blanc translucide, pas de bordure, icône SVG data URI noire.
    {
      const lockSize = 16 / zoom;
      const lockIconSize = 12 / zoom;
      // Centre X à 20 px de la gauche du texte (bord gauche du bouton
      // à 12 px, largement au-delà de la poignée SW qui va jusqu'à 6).
      // Centre Y à 14 px au-dessus du bas du texte.
      const lx = 20 / zoom;
      const ly = t.h - 14 / zoom;

      const lockGroup = document.createElementNS(NS, 'g');
      lockGroup.setAttribute('class', 'planche-page-text-lock-btn');
      lockGroup.setAttribute('transform', `translate(${lx} ${ly})`);

      const lockRect = document.createElementNS(NS, 'rect');
      lockRect.setAttribute('x', -lockSize / 2);
      lockRect.setAttribute('y', -lockSize / 2);
      lockRect.setAttribute('width', lockSize);
      lockRect.setAttribute('height', lockSize);
      lockRect.setAttribute('rx', 3 / zoom);
      lockRect.setAttribute('fill', 'rgba(255, 255, 255, 0.85)');
      lockRect.setAttribute('stroke', 'none');
      lockRect.setAttribute('pointer-events', 'all');
      lockRect.style.cursor = 'pointer';
      lockGroup.appendChild(lockRect);

      // Icône cadenas SVG monochrome (noir), identique à celle des cases.
      // Le "#" de la couleur est encodé en "%23" (obligatoire en data URI).
      const lockSvg = t.locked
        // Cadenas fermé : anse fermée sur le corps
        ? `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="%231e1e2e" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>`
        // Cadenas ouvert : anse détachée à droite
        : `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="%231e1e2e" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 9.9-1"/></svg>`;
      const lockImg = document.createElementNS(NS, 'image');
      lockImg.setAttribute('href', 'data:image/svg+xml;utf8,' + lockSvg);
      lockImg.setAttributeNS('http://www.w3.org/1999/xlink', 'href', 'data:image/svg+xml;utf8,' + lockSvg);
      lockImg.setAttribute('x', -lockIconSize / 2);
      lockImg.setAttribute('y', -lockIconSize / 2);
      lockImg.setAttribute('width', lockIconSize);
      lockImg.setAttribute('height', lockIconSize);
      lockImg.setAttribute('pointer-events', 'none');
      lockImg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
      lockGroup.appendChild(lockImg);

      lockGroup.addEventListener('mousedown', (e) => {
        e.stopPropagation();
        e.preventDefault();
        const textId = t.id;
        this.store.update(() => {
          const p = this.store.getCurrentPage();
          if (!p) return;
          const tt = (p.texts || []).find(x => x.id === textId);
          if (tt) {
            tt.locked = !tt.locked;
          }
        });
        this.refreshSelectionUI();
        this.render(this.store.getState());
      });

      group.appendChild(lockGroup);
    }

    this.svgLayer.appendChild(group);
  },

  // ----------------------------------------------------------
  // Dessine les textes libres au niveau page (au-dessus des cases).
  // Le rendu utilise un wrapper flex (pour centrer verticalement)
  // + un block interne (pour garder les spans inline en flux normal).
  // ----------------------------------------------------------
  _renderPageTextsLayer() {
    this.svgLayer.querySelectorAll('.planche-page-texts-layer').forEach(g => g.remove());

    const page = this.store.getCurrentPage();
    if (!page) return;
    const texts = page.texts || [];
    if (!texts.length) return;

    const NS = SVG_NS;
    const layer = document.createElementNS(NS, 'g');
    layer.setAttribute('class', 'planche-page-texts-layer');

    for (const t of texts) {
      const g = document.createElementNS(NS, 'g');
      g.setAttribute('class', 'planche-page-text');
      g.dataset.pageTextId = t.id;
      g.setAttribute('transform',
        `translate(${t.x} ${t.y}) translate(${t.w / 2} ${t.h / 2}) rotate(${t.rotation || 0}) translate(${-t.w / 2} ${-t.h / 2})`);
      g.setAttribute('opacity', t.opacity ?? 1);

      const fo = document.createElementNS(NS, 'foreignObject');
      fo.setAttribute('x', 0);
      fo.setAttribute('y', 0);
      fo.setAttribute('width', t.w);
      fo.setAttribute('height', t.h);
      fo.style.pointerEvents = 'none';
      fo.style.overflow = 'visible';

      const ts = t.textStyle || {
        fontFamily: 'system-ui', fontSize: 24, color: '#1e1e2e',
        bold: false, italic: false, underline: false, align: 'center'
      };
      const isSelected = (t.id === this.selectedPageTextId);

      const wrapper = document.createElement('div');
      wrapper.setAttribute('xmlns', 'http://www.w3.org/1999/xhtml');
      wrapper.style.cssText = `
        width: ${t.w}px;
        height: ${t.h}px;
        box-sizing: border-box;
        padding: 10px;
        display: flex;
        flex-direction: column;
        justify-content: flex-start;
        ${isSelected ? 'outline: 1px dashed #3b82f6; outline-offset: -1px;' : ''}
      `;

      const contentBlock = document.createElement('div');
      contentBlock.style.cssText = `
        width: 100%;
        font-family: ${ts.fontFamily}, sans-serif;
        font-size: ${ts.fontSize}px;
        color: ${ts.color};
        font-weight: ${ts.bold ? '700' : '400'};
        font-style: ${ts.italic ? 'italic' : 'normal'};
        text-decoration: ${ts.underline ? 'underline' : 'none'};
        text-align: ${ts.align};
        line-height: ${ts.lineHeight ?? 1.25};
        letter-spacing: ${ts.letterSpacing ?? 0}px;
        white-space: pre-wrap;
        overflow-wrap: anywhere;
        word-break: break-word;
      `;

      const hasHtml = t.textHtml && t.textHtml.trim();
      const hasText = t.text && t.text.trim();
      if (hasHtml) {
        contentBlock.innerHTML = t.textHtml;
      } else if (hasText) {
        contentBlock.textContent = t.text;
      } else {
        contentBlock.textContent = 'Tapez votre texte…';
        contentBlock.style.color = '#b0b0b8';
        contentBlock.style.fontStyle = 'italic';
        contentBlock.style.fontSize = Math.min(ts.fontSize, 48) + 'px';
      }

      wrapper.appendChild(contentBlock);
      fo.appendChild(wrapper);
      g.appendChild(fo);

      // Hitbox cliquable (sélection / déplacement)
      const hit = document.createElementNS(NS, 'rect');
      hit.setAttribute('x', 0);
      hit.setAttribute('y', 0);
      hit.setAttribute('width', t.w);
      hit.setAttribute('height', t.h);
      hit.setAttribute('fill', 'transparent');
      hit.setAttribute('pointer-events', 'all');
      hit.style.cursor = 'move';
      hit.addEventListener('mousedown', (e) => {
        e.stopPropagation();
        e.preventDefault();
        this._onPageTextMouseDown(e, t.id);
      });
      g.appendChild(hit);

      layer.appendChild(g);
    }

    this.svgLayer.appendChild(layer);
  },

  // ----------------------------------------------------------
  // Recalcule t.x / t.w / t.h en fonction du contenu actuel et du
  // textStyle, comme le fait le commit d'édition. Utilisé quand on
  // change police / taille / gras / italique / souligné depuis le
  // panneau Propriétés (hors édition), pour que le cadre pointillé
  // s'adapte.
  // ----------------------------------------------------------
  _recomputePageTextBox(t) {
    if (!t) return;
    const ts = t.textStyle || {
      fontFamily: 'system-ui', fontSize: 50,
      bold: false, italic: false, underline: false, align: 'center'
    };
    const contentHtml = (t.textHtml && t.textHtml.trim()) ? t.textHtml : (t.text || '');
    if (!contentHtml.trim()) return;

    const baseCss = `
      position: fixed;
      left: -99999px;
      top: 0;
      padding: 10px;
      box-sizing: border-box;
      font-family: ${ts.fontFamily || 'system-ui'}, sans-serif;
      font-size: ${ts.fontSize}px;
      font-weight: ${ts.bold ? '700' : '400'};
      font-style: ${ts.italic ? 'italic' : 'normal'};
      text-decoration: ${ts.underline ? 'underline' : 'none'};
      line-height: ${ts.lineHeight ?? 1.25};
      letter-spacing: ${ts.letterSpacing ?? 0}px;
    `;

    // Texte brut pour extraire les mots
    const tmp = document.createElement('div');
    tmp.innerHTML = contentHtml;
    const plain = tmp.textContent || '';
    const words = plain.split(/\s+/).filter(w => w.length > 0);

    // Mot le plus long
    let longestWordPx = 0;
    for (const w of words) {
      const m = document.createElement('div');
      m.style.cssText = baseCss + 'display:inline-block;white-space:pre;';
      m.textContent = w;
      document.body.appendChild(m);
      longestWordPx = Math.max(longestWordPx, m.offsetWidth);
      m.remove();
    }

    const minW = Math.max(40, Math.ceil(longestWordPx + 20));
    const finalW = Math.max(minW, t.w);

    // Hauteur à cette largeur
    const measureH = document.createElement('div');
    measureH.style.cssText = baseCss + `
      width: ${finalW}px;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      word-break: break-word;
    `;
    measureH.innerHTML = contentHtml || 'M';
    document.body.appendChild(measureH);
    const naturalH = measureH.offsetHeight;
    measureH.remove();

    const finalH = Math.max(60, Math.ceil(naturalH + 12));

    // Ajuste t.x pour préserver le centrage / alignement droite
    if (finalW !== t.w) {
      const align = ts.align || 'center';
      if (align === 'center') {
        t.x = Math.round(t.x + (t.w - finalW) / 2);
      } else if (align === 'right') {
        t.x = Math.round(t.x + (t.w - finalW));
      }
    }
    t.w = finalW;
    t.h = finalH;
  },

  // ----------------------------------------------------------
  // Édition d'un texte libre de page (overlay + toolbar).
  // ----------------------------------------------------------
  startPageTextEdit(textId) {
    const page = this.store.getCurrentPage();
    if (!page) return;
    const t = (page.texts || []).find(x => x.id === textId);
    if (!t) return;
    if (t.locked) return;

    if (this._pageTextEditActive) this._endPageTextEdit();
    this._pageTextEditActive = true;

    const pageRect = this.pageEl.getBoundingClientRect();
    const screenX = pageRect.left + t.x * this.zoom;
    const screenY = pageRect.top + t.y * this.zoom;
    const screenW = t.w * this.zoom;
    const screenH = t.h * this.zoom;

    const overlay = document.createElement('div');
    overlay.className = 'planche-page-text-edit-overlay';

    const ts = t.textStyle || {
      fontFamily: 'system-ui', fontSize: 50, color: '#1e1e2e',
      bold: false, italic: false, underline: false, align: 'center'
    };

    // Snapshot pour pouvoir restaurer l'état d'origine en cas d'annulation.
    // On fait une copie shallow (tous les champs de textStyle sont plats).
    const originalTextStyleSnapshot = t.textStyle ? { ...t.textStyle } : null;

    overlay.style.cssText = `
      position: fixed;
      left: ${screenX}px;
      top: ${screenY}px;
      width: ${screenW}px;
      height: ${screenH}px;
      padding: 4px;
      box-sizing: border-box;
      border: 2px dashed #3b82f6;
      background: rgba(255, 255, 255, 0.98);
      color: ${ts.color};
      font-family: ${ts.fontFamily}, sans-serif;
      font-size: ${ts.fontSize * this.zoom}px;
      font-weight: ${ts.bold ? '700' : '400'};
      font-style: ${ts.italic ? 'italic' : 'normal'};
      text-decoration: ${ts.underline ? 'underline' : 'none'};
      text-align: ${ts.align};
      line-height: ${ts.lineHeight ?? 1.25};
      letter-spacing: ${(ts.letterSpacing ?? 0) * this.zoom}px;
      outline: none;
      z-index: 9999;
      overflow: auto;
      display: flex;
      flex-direction: column;
      justify-content: center;
    `;

    // Wrapper interne block : le flux reste inline pour les spans.
    const contentBlock = document.createElement('div');
    contentBlock.className = 'planche-page-text-content';
    contentBlock.contentEditable = 'true';
    contentBlock.style.cssText = 'width:100%;min-height:1.2em;white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word;outline:none;';
    if (t.textHtml && t.textHtml.trim()) {
      contentBlock.innerHTML = t.textHtml;
    } else if (t.text && t.text.trim()) {
      contentBlock.textContent = t.text;
    }

    // Reconversion px page → px écran (× zoom) pour les spans existants.
    contentBlock.querySelectorAll('span[style*="font-size"]').forEach(sp => {
      const fs = parseFloat(sp.style.fontSize);
      if (!isNaN(fs)) {
        sp.dataset.pageFontSize = String(fs);
        sp.style.fontSize = (fs * this.zoom) + 'px';
      }
    });

    overlay.appendChild(contentBlock);

    // Cache les poignées / cadre pendant l'édition.
    this.svgLayer.querySelectorAll('.planche-page-text-selection').forEach(g => g.remove());

    document.body.appendChild(overlay);
    this._pageTextEditOverlay = overlay;
    this._pageTextEditContentBlock = contentBlock;

    contentBlock.focus();
    const range = document.createRange();
    range.selectNodeContents(contentBlock);
    range.collapse(false);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);

    // --- Barre de styles flottante ---
    const toolbar = document.createElement('div');
    toolbar.className = 'planche-page-text-toolbar';
    const toolbarTop = (screenY + screenH + 6 > window.innerHeight - 50)
      ? Math.max(4, screenY - 46)
      : screenY + screenH + 6;
    toolbar.style.cssText = `
      position: fixed;
      left: ${screenX}px;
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
      <div style="display:inline-flex;flex-direction:column;gap:2px;align-items:stretch;">
        <input type="number" data-cmd="size" min="5" max="200" step="1" value="${Math.round(ts.fontSize)}" style="width:58px;padding:2px 4px;font-size:12px;border:1px solid #dcdce0;border-radius:4px;text-align:center;">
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
      <input type="color" data-cmd="color" value="${ts.color}" style="width:28px;height:24px;padding:0;border:1px solid #dcdce0;border-radius:4px;cursor:pointer;">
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
      <button data-cmd="ok" style="padding:0 10px;height:26px;border:1px solid #2563eb;border-radius:4px;background:#3b82f6;color:#fff;cursor:pointer;font-weight:600;">OK</button>
    `;
    document.body.appendChild(toolbar);
    this._pageTextEditToolbar = toolbar;

    // Suivi de la sélection dans l'overlay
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
    this._pageTextEditSelectionHandler = onSelectionChange;

    const restoreSelection = () => {
      if (!savedRange) return;
      const s = window.getSelection();
      s.removeAllRanges();
      s.addRange(savedRange);
    };

    try { document.execCommand('styleWithCSS', false, true); } catch (e) {}

    // B / I / U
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
    colorInput.addEventListener('mousedown', (e) => { e.stopPropagation(); });
    colorInput.addEventListener('input', () => {
      restoreSelection();
      contentBlock.focus();
      try { document.execCommand('styleWithCSS', false, true); } catch (e) {}
      document.execCommand('foreColor', false, colorInput.value);
    });

    // Police
    const fontSelect = toolbar.querySelector('[data-cmd="font"]');
    fontSelect.addEventListener('mousedown', (e) => { e.stopPropagation(); });
    fontSelect.addEventListener('change', () => {
      restoreSelection();
      contentBlock.focus();
      try { document.execCommand('styleWithCSS', false, true); } catch (e) {}
      document.execCommand('fontName', false, fontSelect.value);
    });

    // Taille : input + preset, applique sur la SÉLECTION via extractContents.
    const sizeInput = toolbar.querySelector('[data-cmd="size"]');
    const sizePreset = toolbar.querySelector('[data-cmd="size-preset"]');
    sizeInput.addEventListener('mousedown', (e) => e.stopPropagation());
    sizePreset.addEventListener('mousedown', (e) => e.stopPropagation());

    const applySize = (px) => {
      if (!savedRange) return;
      px = Math.max(5, Math.min(200, px));

      contentBlock.focus();
      const s = window.getSelection();
      s.removeAllRanges();
      s.addRange(savedRange);

      const r = s.getRangeAt(0);
      if (r.collapsed) return;

      let spanEl = null;
      let node = r.startContainer;
      while (node && node !== contentBlock) {
        if (node.nodeType === 1 && node.tagName === 'SPAN' && node.style && node.style.fontSize) {
          spanEl = node;
          break;
        }
        node = node.parentNode;
      }
      if (spanEl) {
        let endNode = r.endContainer;
        let sameSpan = false;
        while (endNode && endNode !== contentBlock) {
          if (endNode === spanEl) { sameSpan = true; break; }
          endNode = endNode.parentNode;
        }
        if (sameSpan) {
          spanEl.style.fontSize = (px * this.zoom) + 'px';
          spanEl.dataset.pageFontSize = String(px);
          return;
        }
      }

      const fragment = r.extractContents();
      const wrapper = document.createElement('span');
      wrapper.style.fontSize = (px * this.zoom) + 'px';
      wrapper.dataset.pageFontSize = String(px);
      wrapper.appendChild(fragment);
      r.insertNode(wrapper);

      const newRange = document.createRange();
      newRange.selectNodeContents(wrapper);
      s.removeAllRanges();
      s.addRange(newRange);
      savedRange = newRange.cloneRange();
    };

    sizeInput.addEventListener('change', () => {
      const px = +sizeInput.value;
      if (!isNaN(px) && px >= 5) {
        applySize(px);
        sizePreset.value = '';
      }
    });

    sizePreset.addEventListener('change', () => {
      const px = +sizePreset.value;
      if (!isNaN(px) && px > 0) {
        sizeInput.value = px;
        applySize(px);
      }
      sizePreset.value = '';
    });

    // --- Interlignage (temps réel, modifie t.textStyle) ---
    const lhToolbar = toolbar.querySelector('[data-cmd="line-height"]');
    if (lhToolbar) {
      lhToolbar.addEventListener('input', () => {
        if (!t.textStyle) t.textStyle = {};
        const v = parseFloat(lhToolbar.value);
        t.textStyle.lineHeight = v;
        contentBlock.style.lineHeight = v;
      });
    }

    // --- Espacement des lettres (temps réel) ---
    const lsToolbar = toolbar.querySelector('[data-cmd="letter-spacing"]');
    if (lsToolbar) {
      lsToolbar.addEventListener('input', () => {
        if (!t.textStyle) t.textStyle = {};
        const v = parseFloat(lsToolbar.value);
        t.textStyle.letterSpacing = v;
        contentBlock.style.letterSpacing = (v * this.zoom) + 'px';
      });
    }

    // Commit : mesure finale, reconversion spans, sauvegarde, suppression si vide.
    const commit = () => {
      if (!this._pageTextEditActive) return;
      this._pageTextEditActive = false;

      // Au cas où l'utilisateur aurait modifié l'interlignage ou
      // l'espacement via la toolbar pendant l'édition, on relit t.textStyle
      // pour que la mesure soit cohérente avec l'état sauvegardé.
      const tsCommit = t.textStyle || ts;
      const measureCss = `
        position: fixed;
        left: -99999px;
        top: 0;
        padding: 8px;
        box-sizing: border-box;
        font-family: ${tsCommit.fontFamily}, sans-serif;
        font-size: ${tsCommit.fontSize * this.zoom}px;
        font-weight: ${tsCommit.bold ? '700' : '400'};
        font-style: ${tsCommit.italic ? 'italic' : 'normal'};
        text-decoration: ${tsCommit.underline ? 'underline' : 'none'};
        line-height: ${tsCommit.lineHeight ?? 1.25};
        letter-spacing: ${(tsCommit.letterSpacing ?? 0) * this.zoom}px;
      `;
      // Mesure du MOT LE PLUS LONG (indivisible), pas du texte entier.
      // C'est ce mot qui fixe le plancher de largeur de la boîte.
      // Mesurer la largeur totale du texte sur une ligne ferait
      // disparaître le wrapping visuel à chaque commit.
      const plainForMeasure = (typeof contentBlock.innerText === 'string' && contentBlock.innerText.length > 0)
        ? contentBlock.innerText
        : (contentBlock.textContent || '');
      const words = plainForMeasure.split(/\s+/).filter(w => w.length > 0);
      let longestWordPx = 0;
      for (const w of words) {
        const m = document.createElement('div');
        m.style.cssText = measureCss + `display: inline-block; white-space: pre;`;
        m.textContent = w;
        document.body.appendChild(m);
        longestWordPx = Math.max(longestWordPx, m.offsetWidth);
        m.remove();
      }

      const minW = Math.max(40, Math.ceil((longestWordPx + 8) / this.zoom));
      // On garde la largeur courante de la boîte (celle que l'utilisateur
      // voit pendant l'édition), avec le plancher = mot le plus long.
      // → le wrapping visuel est préservé.
      const finalW = Math.max(minW, t.w);

      // Hauteur mesurée avec cette largeur, en respectant le wrapping.
      // On mesure avec le HTML normalisé (voir plus bas) pour éviter les
      // surprises liées aux <div> du contentEditable.
      // Normalise div → br AVANT la mesure, pour que la hauteur mesurée
      // corresponde exactement à ce qui sera rendu hors édition.
      // (Sinon le measure voit des <div> et le rendu voit des <br> —
      // sur certains contenus, les hauteurs diffèrent légèrement, ce qui
      // cause un débordement mangé en haut et en bas.)
      const normalized = contentBlock.cloneNode(true);
      normalized.querySelectorAll('div, p').forEach(el => {
        if (!el.parentNode) return;
        const hasPrev = el.previousSibling;
        if (hasPrev) {
          const br = document.createElement('br');
          el.parentNode.insertBefore(br, el);
        }
        while (el.firstChild) el.parentNode.insertBefore(el.firstChild, el);
        el.remove();
      });
      const normalizedHtml = normalized.innerHTML;

      const measureH = document.createElement('div');
      measureH.style.cssText = measureCss + `
        width: ${finalW * this.zoom}px;
        white-space: pre-wrap;
        overflow-wrap: anywhere;
        word-break: break-word;
      `;
      measureH.innerHTML = normalizedHtml || 'M';
      document.body.appendChild(measureH);
      const naturalH = measureH.offsetHeight;
      measureH.remove();

      // Marge verticale finale : +24 px page en plus de la hauteur mesurée
      // (naturalH inclut déjà le padding du measure). Ça donne ~12 px
      // de marge visible entre le texte et le cadre pointillé en haut
      // et en bas à zoom 1.
      const finalH = Math.max(60, Math.ceil((naturalH + 12) / this.zoom));
      const align = ts.align || 'center';
      if (finalW !== t.w) {
        if (align === 'center') {
          t.x = Math.round(t.x + (t.w - finalW) / 2);
        } else if (align === 'right') {
          t.x = Math.round(t.x + (t.w - finalW));
        }
      }
      t.w = finalW;
      t.h = finalH;

      // Reconversion des spans en px page.
      contentBlock.querySelectorAll('span[data-page-font-size]').forEach(sp => {
        sp.style.fontSize = sp.dataset.pageFontSize + 'px';
        delete sp.dataset.pageFontSize;
      });

      // Normalisation : les retours à la ligne (Entrée) sont stockés
      // par le navigateur en <div> ou <p> (pas en <br>). On les convertit
      // en <br> pour un rendu uniforme au prochain affichage.
      // (Sinon, sur certains navigateurs, les <div> peuvent être ignorés
      // lors du réaffichage hors édition.)
      const cloned = contentBlock.cloneNode(true);
      cloned.querySelectorAll('div, p').forEach(el => {
        if (!el.parentNode) return;
        const hasPrev = el.previousSibling;
        if (hasPrev) {
          const br = document.createElement('br');
          el.parentNode.insertBefore(br, el);
        }
        while (el.firstChild) el.parentNode.insertBefore(el.firstChild, el);
        el.remove();
      });

      const newHtml = cloned.innerHTML;
      // innerText préserve les sauts de ligne visuels (issus des <div>
      // et <br> créés par Entrée dans un contentEditable), contrairement
      // à textContent qui les perd.
      const newPlain = (typeof contentBlock.innerText === 'string' && contentBlock.innerText.length > 0)
        ? contentBlock.innerText
        : (contentBlock.textContent || '');
      const isEmpty = !(newHtml && newHtml.trim()) && !(newPlain && newPlain.trim());

      if (isEmpty) {
        this.store.update(() => {
          const p = this.store.getCurrentPage();
          if (p) p.texts = (p.texts || []).filter(x => x.id !== t.id);
        });
        if (this.selectedPageTextId === t.id) {
          this.selectedPageTextId = null;
        }
      } else {
        this.store.update(() => {
          t.textHtml = newHtml;
          t.text = newPlain;
        });
      }

      this._endPageTextEdit();
      this.renderProps();
    };

    const cancel = () => {
      if (!this._pageTextEditActive) return;
      this._pageTextEditActive = false;
      // Restaure le textStyle d'origine (au cas où les sliders
      // interlignage / espacement de la toolbar ont été bougés
      // pendant l'édition). On fait une copie shallow : les champs
      // sont plats, pas de sous-objet imbriqué.
      if (originalTextStyleSnapshot) {
        t.textStyle = originalTextStyleSnapshot;
      }
      this._endPageTextEdit();
    };

    // Bouton OK
    toolbar.querySelector('[data-cmd="ok"]').addEventListener('mousedown', (e) => {
      e.preventDefault();
      commit();
    });

    // Commit sur clic extérieur (phase capture pour passer avant la hitbox).
    const onDocMouseDown = (ev) => {
      if (!this._pageTextEditActive) return;
      if (toolbar.contains(ev.target)) return;
      if (overlay.contains(ev.target)) return;
      ev.stopPropagation();
      ev.preventDefault();
      commit();
    };
    document.addEventListener('mousedown', onDocMouseDown, true);
    this._pageTextEditMouseDownHandler = onDocMouseDown;

    overlay.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        cancel();
      }
    });
  },

  _endPageTextEdit() {
    if (this._pageTextEditOverlay) {
      this._pageTextEditOverlay.remove();
      this._pageTextEditOverlay = null;
    }
    this._pageTextEditContentBlock = null;
    if (this._pageTextEditToolbar) {
      this._pageTextEditToolbar.remove();
      this._pageTextEditToolbar = null;
    }
    if (this._pageTextEditSelectionHandler) {
      document.removeEventListener('selectionchange', this._pageTextEditSelectionHandler);
      this._pageTextEditSelectionHandler = null;
    }
    if (this._pageTextEditMouseDownHandler) {
      document.removeEventListener('mousedown', this._pageTextEditMouseDownHandler, true);
      this._pageTextEditMouseDownHandler = null;
    }
  },

  // ----------------------------------------------------------
  // Panneau Propriétés pour un texte libre de page.
  // ----------------------------------------------------------
   _renderPageTextProps(t) {
    const xCm = this.store.pxToCm(t.x).toFixed(2);
    const yCm = this.store.pxToCm(t.y).toFixed(2);
    const wCm = this.store.pxToCm(t.w).toFixed(2);
    const hCm = this.store.pxToCm(t.h).toFixed(2);
    const align = (t.textStyle && t.textStyle.align) || 'left';
    const ts = t.textStyle || {
      fontFamily: 'system-ui', fontSize: 50, color: '#1e1e2e',
      bold: false, italic: false, underline: false, align: 'center'
    };

    // Petite fonction utilitaire pour construire un tiroir.
    const drawer = (id, title, icon, bodyHtml) => `
      <div class="planche-drawer${this._drawers[id] ? '' : ' closed'}" data-drawer-id="${id}">
        <button class="planche-drawer-header" data-action="toggle-drawer" data-drawer-id="${id}" type="button">
          <span class="planche-drawer-arrow">▼</span>
          <span class="planche-drawer-title">${title}</span>
          ${icon ? `<span class="planche-drawer-icon">${icon}</span>` : ''}
        </button>
        <div class="planche-drawer-body">${bodyHtml}</div>
      </div>
    `;

    this.propsContentEl.innerHTML = `
      ${drawer('ptext-size', 'Taille et position', '📐', `
        <div class="prop-row"><label>X</label><input type="number" step="0.1" id="ptext-x" value="${xCm}"><span class="unit">cm</span></div>
        <div class="prop-row"><label>Y</label><input type="number" step="0.1" id="ptext-y" value="${yCm}"><span class="unit">cm</span></div>
        <div class="prop-row"><label>L</label><input type="number" step="0.1" id="ptext-w" value="${wCm}"><span class="unit">cm</span></div>
        <div class="prop-row"><label>H</label><input type="number" step="0.1" id="ptext-h" value="${hCm}"><span class="unit">cm</span></div>
        <div class="prop-row">
          <label title="Rotation">↻</label>
          <input type="range" id="ptext-rot" min="0" max="360" step="1" value="${t.rotation || 0}" style="flex:1;">
          <span class="unit" id="ptext-rot-val">${t.rotation || 0}°</span>
        </div>
        <div class="prop-row">
          <label title="Opacité">◐</label>
          <input type="range" id="ptext-op" min="0" max="100" step="1" value="${Math.round((t.opacity ?? 1) * 100)}" style="flex:1;">
          <span class="unit" id="ptext-op-val">${Math.round((t.opacity ?? 1) * 100)}</span>
        </div>
      `)}

      ${drawer('ptext-text', 'Outils texte', '🅣', `
        <!-- Bouton Éditer le texte : fond blanc, bordure noire, icône et texte noirs -->
        <div class="prop-row">
          <button id="ptext-edit" class="planche-page-text-edit-btn" ${t.locked ? 'disabled' : ''} title="Éditer le texte" style="width:100%;">
            <img src="assets/crayon.svg" alt="">
            <span>Éditer le texte</span>
          </button>
        </div>
        <!-- Ligne unique : police + couleur texte -->
        <div class="prop-row" style="gap:6px;">
          <label title="Police" style="font-size:11px;color:#888;min-width:20px;">Po</label>
          <select id="ptext-font" style="flex:1;min-width:0;max-width:110px;font-size:12px;">
            ${buildFontOptionsHTML(ts.fontFamily || 'system-ui')}
          </select>
          <input type="color" id="ptext-color" value="${ts.color || '#1e1e2e'}" style="flex:0 0 auto;width:32px;padding:2px;height:24px;" title="Couleur du texte">
        </div>
        <!-- Taille : range + number -->
        <div class="prop-row">
          <label title="Taille" style="min-width:44px;">Taille</label>
          <input type="range" id="ptext-fontsize" min="8" max="200" step="1" value="${ts.fontSize || 50}" style="flex:1;min-width:0;">
          <input type="number" id="ptext-fontsize-input" min="8" max="200" step="1" value="${ts.fontSize || 50}" style="width:52px;padding:3px 6px;font-size:12px;border:1px solid #dcdce0;border-radius:4px;">
        </div>
        <!-- G / I / S -->
        <div class="prop-row" style="gap:6px;">
          <button id="ptext-bold" title="Gras" style="flex:1;padding:4px 8px;border:1px solid #dcdce0;border-radius:4px;background:${ts.bold ? '#3b82f6' : '#f0f0f3'};color:${ts.bold ? '#fff' : '#1e1e2e'};cursor:pointer;font-weight:700;">G</button>
          <button id="ptext-italic" title="Italique" style="flex:1;padding:4px 8px;border:1px solid #dcdce0;border-radius:4px;background:${ts.italic ? '#3b82f6' : '#f0f0f3'};color:${ts.italic ? '#fff' : '#1e1e2e'};cursor:pointer;font-style:italic;">I</button>
          <button id="ptext-underline" title="Souligné" style="flex:1;padding:4px 8px;border:1px solid #dcdce0;border-radius:4px;background:${ts.underline ? '#3b82f6' : '#f0f0f3'};color:${ts.underline ? '#fff' : '#1e1e2e'};cursor:pointer;text-decoration:underline;">S</button>
        </div>
        <!-- Alignements -->
        <div class="prop-row" style="gap:6px;">
          <button data-align="left" title="Aligner à gauche" style="flex:1;padding:6px;border:1px solid #dcdce0;border-radius:4px;cursor:pointer;font-size:12px;background:${align === 'left' ? '#3b82f6' : '#f0f0f3'};color:${align === 'left' ? '#fff' : '#1e1e2e'};">⇤</button>
          <button data-align="center" title="Centrer" style="flex:1;padding:6px;border:1px solid #dcdce0;border-radius:4px;cursor:pointer;font-size:12px;background:${align === 'center' ? '#3b82f6' : '#f0f0f3'};color:${align === 'center' ? '#fff' : '#1e1e2e'};">≡</button>
          <button data-align="right" title="Aligner à droite" style="flex:1;padding:6px;border:1px solid #dcdce0;border-radius:4px;cursor:pointer;font-size:12px;background:${align === 'right' ? '#3b82f6' : '#f0f0f3'};color:${align === 'right' ? '#fff' : '#1e1e2e'};">⇥</button>
        </div>
        <!-- Interlignage -->
        <div class="prop-row">
          <label title="Interlignage (multiplicateur)" style="min-width:44px;font-size:11px;">Inter.</label>
          <input type="range" id="ptext-lineheight" min="0.8" max="2.5" step="0.05" value="${ts.lineHeight ?? 1.25}" style="flex:1;min-width:0;">
          <span class="unit" id="ptext-lineheight-val" style="min-width:30px;font-size:11px;">${(ts.lineHeight ?? 1.25).toFixed(2)}</span>
        </div>
        <!-- Espacement des lettres -->
        <div class="prop-row">
          <label title="Espacement des lettres (en px)" style="min-width:44px;font-size:11px;">Esp.</label>
          <input type="range" id="ptext-letterspacing" min="-2" max="10" step="0.5" value="${ts.letterSpacing ?? 0}" style="flex:1;min-width:0;">
          <span class="unit" id="ptext-letterspacing-val" style="min-width:30px;font-size:11px;">${ts.letterSpacing ?? 0}</span>
        </div>
      `)}

      <div class="prop-row">
        <button id="ptext-del" style="flex:1;padding:6px;border:1px solid #dcdce0;border-radius:4px;background:#f0f0f3;cursor:pointer;font-size:12px;">🗑 Supprimer</button>
      </div>
    `;

    // Attache les écouteurs des tiroirs (comme pour les cases et la page)
    this.propsContentEl.querySelectorAll('.planche-drawer-header').forEach(header => {
      header.addEventListener('click', () => {
        const id = header.dataset.drawerId;
        if (id) this._toggleDrawer(id);
      });
    });

    const commitPos = () => {
      const xCm = +this.propsEl.querySelector('#ptext-x').value;
      const yCm = +this.propsEl.querySelector('#ptext-y').value;
      const wCm = Math.max(0.2, +this.propsEl.querySelector('#ptext-w').value);
      const hCm = Math.max(0.2, +this.propsEl.querySelector('#ptext-h').value);
      this.store.update(() => {
        t.x = Math.round(this.store.cmToPx(xCm));
        t.y = Math.round(this.store.cmToPx(yCm));
        t.w = Math.round(this.store.cmToPx(wCm));
        t.h = Math.round(this.store.cmToPx(hCm));
      });
    };
    ['#ptext-x', '#ptext-y', '#ptext-w', '#ptext-h'].forEach(sel => {
      this.propsEl.querySelector(sel).addEventListener('change', commitPos);
    });

    const rotInput = this.propsEl.querySelector('#ptext-rot');
    rotInput.addEventListener('input', (e) => {
      t.rotation = +e.target.value;
      const lbl = this.propsEl.querySelector('#ptext-rot-val');
      if (lbl) lbl.textContent = t.rotation + '°';
      const g = this.svgLayer.querySelector(`.planche-page-text[data-page-text-id="${t.id}"]`);
      if (g) {
        g.setAttribute('transform',
          `translate(${t.x} ${t.y}) translate(${t.w / 2} ${t.h / 2}) rotate(${t.rotation}) translate(${-t.w / 2} ${-t.h / 2})`);
      }
    });
    rotInput.addEventListener('change', () => {
      this.store.update(() => {});
    });

    const opInput = this.propsEl.querySelector('#ptext-op');
    opInput.addEventListener('input', (e) => {
      t.opacity = +e.target.value / 100;
      const lbl = this.propsEl.querySelector('#ptext-op-val');
      if (lbl) lbl.textContent = e.target.value;
      const g = this.svgLayer.querySelector(`.planche-page-text[data-page-text-id="${t.id}"]`);
      if (g) g.setAttribute('opacity', t.opacity);
    });
    opInput.addEventListener('change', () => {
      this.store.update(() => {});
    });

    // --- Mise en forme globale du texte ---
    const ensureTextStyle = () => {
      if (!t.textStyle) {
        t.textStyle = {
          fontFamily: 'system-ui', fontSize: 50, color: '#1e1e2e',
          bold: false, italic: false, underline: false, align: 'center'
        };
      }
    };

    const fontSelect = this.propsEl.querySelector('#ptext-font');
    if (fontSelect) {
      fontSelect.addEventListener('change', (e) => {
        ensureTextStyle();
        t.textStyle.fontFamily = e.target.value;
        this._recomputePageTextBox(t);
        this.store.update(() => {});
        this._renderPageTextsLayer();
        this.refreshSelectionUI();
        this.renderProps();
      });
    }

    // Taille : range + number
    const fontSizeSlider = this.propsEl.querySelector('#ptext-fontsize');
    const fontSizeNumber = this.propsEl.querySelector('#ptext-fontsize-input');

    const applyGlobalFontSize = (v) => {
      let val = +v;
      if (isNaN(val)) val = ts.fontSize || 50;
      val = Math.max(8, Math.min(200, Math.round(val)));
      ensureTextStyle();

      // Retirer tous les font-size inline des spans dans textHtml,
      // pour que la nouvelle taille globale s'applique uniformément
      // à tout le texte. Les autres styles (couleur, gras, italique,
      // souligné, police) des spans sont préservés.
      if (t.textHtml) {
        const div = document.createElement('div');
        div.innerHTML = t.textHtml;
        div.querySelectorAll('span[style*="font-size"]').forEach(sp => {
          sp.style.fontSize = '';
          if (!sp.getAttribute('style') || !sp.getAttribute('style').trim()) {
            const parent = sp.parentNode;
            while (sp.firstChild) parent.insertBefore(sp.firstChild, sp);
            parent.removeChild(sp);
          }
        });
        t.textHtml = div.innerHTML;
      }

      t.textStyle.fontSize = val;
      if (fontSizeSlider) fontSizeSlider.value = val;
      if (fontSizeNumber) fontSizeNumber.value = val;
      this._recomputePageTextBox(t);
      this.store.update(() => {});
      this._renderPageTextsLayer();
      this.refreshSelectionUI();
    };

    if (fontSizeSlider) {
      fontSizeSlider.addEventListener('input', (e) => {
        const v = +e.target.value;
        // Mise à jour visuelle rapide sans re-render du panneau :
        // on synchronise juste le champ number à côté.
        if (fontSizeNumber) fontSizeNumber.value = v;
        t.textStyle = t.textStyle || {};
        t.textStyle.fontSize = v;
        const g = this.svgLayer.querySelector(`.planche-page-text[data-page-text-id="${t.id}"]`);
        if (g) {
          const contentBlock = g.querySelector('foreignObject > div > div');
          if (contentBlock) contentBlock.style.fontSize = v + 'px';
        }
      });
      fontSizeSlider.addEventListener('change', (e) => {
        applyGlobalFontSize(e.target.value);
      });
    }

    if (fontSizeNumber) {
      fontSizeNumber.addEventListener('change', (e) => {
        applyGlobalFontSize(e.target.value);
      });
    }

    const colorInput = this.propsEl.querySelector('#ptext-color');
    if (colorInput) {
      colorInput.addEventListener('input', (e) => {
        ensureTextStyle();
        t.textStyle.color = e.target.value;
        this.store.update(() => {});
        this._renderPageTextsLayer();
        this.refreshSelectionUI();
      });
    }

    const boldBtn = this.propsEl.querySelector('#ptext-bold');
    if (boldBtn) {
      boldBtn.addEventListener('click', () => {
        ensureTextStyle();
        t.textStyle.bold = !t.textStyle.bold;
        this._recomputePageTextBox(t);
        this.store.update(() => {});
        this._renderPageTextsLayer();
        this.refreshSelectionUI();
        this.renderProps();
      });
    }
    const italicBtn = this.propsEl.querySelector('#ptext-italic');
    if (italicBtn) {
      italicBtn.addEventListener('click', () => {
        ensureTextStyle();
        t.textStyle.italic = !t.textStyle.italic;
        this._recomputePageTextBox(t);
        this.store.update(() => {});
        this._renderPageTextsLayer();
        this.refreshSelectionUI();
        this.renderProps();
      });
    }
    const underlineBtn = this.propsEl.querySelector('#ptext-underline');
    if (underlineBtn) {
      underlineBtn.addEventListener('click', () => {
        ensureTextStyle();
        t.textStyle.underline = !t.textStyle.underline;
        this._recomputePageTextBox(t);
        this.store.update(() => {});
        this._renderPageTextsLayer();
        this.refreshSelectionUI();
        this.renderProps();
      });
    }

    ['left', 'center', 'right'].forEach(a => {
      const btn = this.propsEl.querySelector(`[data-align="${a}"]`);
      if (btn) {
        btn.addEventListener('click', () => {
          if (!t.textStyle) {
            t.textStyle = {
              fontFamily: 'system-ui', fontSize: 50, color: '#1e1e2e',
              bold: false, italic: false, underline: false, align: 'left'
            };
          }
          t.textStyle.align = a;
          this.store.update(() => {});
          this.renderProps();
        });
      }
    });

    // --- Interlignage ---
    const lhInput = this.propsEl.querySelector('#ptext-lineheight');
    if (lhInput) {
      // Pendant le drag : mise à jour ciblée sur le DOM (rapide, sans
      // recalculer la boîte ni re-render le panneau). On cible le
      // contentBlock du texte concerné pour ne pas toucher les autres.
      lhInput.addEventListener('input', (e) => {
        ensureTextStyle();
        const v = parseFloat(e.target.value);
        t.textStyle.lineHeight = v;
        const lbl = this.propsEl.querySelector('#ptext-lineheight-val');
        if (lbl) lbl.textContent = v.toFixed(2);
        const g = this.svgLayer.querySelector(`.planche-page-text[data-page-text-id="${t.id}"]`);
        if (g) {
          const contentBlock = g.querySelector('foreignObject > div > div');
          if (contentBlock) contentBlock.style.lineHeight = v;
        }
      });
      // Au relâchement : on recalcule la boîte (la hauteur naturelle
      // du texte change avec l'interlignage) puis on persiste.
      lhInput.addEventListener('change', () => {
        this._recomputePageTextBox(t);
        this.store.update(() => {});
        this._renderPageTextsLayer();
        this.refreshSelectionUI();
        this.renderProps();
      });
    }

    // --- Espacement des lettres ---
    const lsInput = this.propsEl.querySelector('#ptext-letterspacing');
    if (lsInput) {
      lsInput.addEventListener('input', (e) => {
        ensureTextStyle();
        const v = parseFloat(e.target.value);
        t.textStyle.letterSpacing = v;
        const lbl = this.propsEl.querySelector('#ptext-letterspacing-val');
        if (lbl) lbl.textContent = v;
        const g = this.svgLayer.querySelector(`.planche-page-text[data-page-text-id="${t.id}"]`);
        if (g) {
          const contentBlock = g.querySelector('foreignObject > div > div');
          if (contentBlock) contentBlock.style.letterSpacing = v + 'px';
        }
      });
      lsInput.addEventListener('change', () => {
        // L'espacement des lettres change aussi la largeur minimale
        // (mot le plus long plus large), donc on recalcule la boîte.
        this._recomputePageTextBox(t);
        this.store.update(() => {});
        this._renderPageTextsLayer();
        this.refreshSelectionUI();
        this.renderProps();
      });
    }

    const editBtn = this.propsEl.querySelector('#ptext-edit');
    if (editBtn) {
      editBtn.addEventListener('click', () => {
        this.startPageTextEdit(t.id);
      });
    }

    const delBtn = this.propsEl.querySelector('#ptext-del');
    if (delBtn) {
      delBtn.addEventListener('click', () => {
        this._deletePageText(t.id);
      });
    }
  },
  // ----------------------------------------------------------
  // Supprime un texte libre de page.
  // ----------------------------------------------------------
  _deletePageText(textId) {
    this.store.update(() => {
      const p = this.store.getCurrentPage();
      if (!p) return;
      p.texts = (p.texts || []).filter(x => x.id !== textId);
    });
    if (this.selectedPageTextId === textId) {
      this.selectedPageTextId = null;
    }
    this.renderProps();
  },

  // ----------------------------------------------------------
  // Active/désactive le bouton Sculpter selon la sélection
  // et l'état de verrou de la case courante.
  // ----------------------------------------------------------
  _updateSculptBtnState() {
    // Le bouton Sculpter est désormais uniquement dans la colonne
    // gauche (il a été retiré de la topbar). Cette méthode ne pilote
    // donc plus qu'un seul bouton.
    const c = this.selectedCaseId ? this.store.getCase(this.selectedCaseId) : null;
    const canSculpt = c && !c.locked;

    const btnCol = this.container.querySelector('.planche-add-sculpt-btn');
    if (btnCol) {
      btnCol.disabled = !canSculpt;
      btnCol.classList.toggle('active', !!this.sculptMode);
    }
  },
  // ----------------------------------------------------------
  // Active/désactive le bouton Supprimer selon la sélection.
  // ----------------------------------------------------------
  _updateDeleteBtnState() {
    const btn = this.container.querySelector('button[data-action="delete"]');
    if (!btn) return;
    btn.disabled = !this.selectedCaseId;
  },

    // ----------------------------------------------------------
  // Synchronise l'état visuel des boutons de forme de case.
  // - En mode "Dessiner" : la forme courante est marquée active
  //   (indique à l'utilisateur ce qu'il va tracer au prochain drag).
  // - En mode "Poser" : aucun bouton actif, car le clic sur
  //   [Rect]/[Ovale] est une action ponctuelle (créer au centre),
  //   pas un état persistant.
  // ----------------------------------------------------------
  _updateDrawCaseBtnState() {
    this.container.querySelectorAll('.planche-draw-case-btn').forEach(btn => {
      const shape = btn.dataset.addCase;
      const isActive = this._caseMode === 'draw' && shape === this.caseShape;
      btn.classList.toggle('active', isActive);
    });
  },
  // ----------------------------------------------------------
  // Active/désactive le mode sélection multiple.
  // Désactive les autres modes (sculpt, resize-sans-contenu) pour
  // éviter les conflits. En sortie de mode, on désélectionne tout.
  // ----------------------------------------------------------
  _toggleMultiSelectMode() {
    this._multiSelectMode = !this._multiSelectMode;

    if (this._multiSelectMode) {
      // Sortie des autres modes pour éviter les comportements mêlés
      this.sculptMode = false;
      this._contentResizeMode = false;
      // Exclusion avec le mode "sélection simple" : les deux ne
      // peuvent pas être actifs en même temps (leur effet sur le
      // clic au fond est contradictoire).
      if (this._simpleSelectMode) {
        this._simpleSelectMode = false;
        this._updateSimpleSelectBtnState();
      }
      // On efface la sélection simple (mono-case)
      this.selectedCaseId = null;
      this.selectedPageTextId = null;
      this.store.update(s => { s.ui.activeCaseId = null; });
      this._multiSelection.clear();
      this.eventBus.emit('case:selection-changed', { caseId: null });
    } else {
      // Sortie de mode : on vide la sélection multiple
      this._multiSelection.clear();
    }

    this._updateMultiSelectBtnState();
    this.refreshSelectionUI();
    this.renderProps();
    this.render(this.store.getState());
  },

  // ----------------------------------------------------------
  // Active/désactive le mode "sélection simple".
  // En mode actif : un clic sur le FOND de la page désélectionne
  // sans créer de case. Le clic sur une case existante reste
  // inchangé (sélection + drag). Exclusif avec le multi-select.
  // ----------------------------------------------------------
  _toggleSimpleSelectMode() {
    this._simpleSelectMode = !this._simpleSelectMode;

    if (this._simpleSelectMode) {
      // Sortie des autres modes
      this.sculptMode = false;
      this._contentResizeMode = false;
      // Exclusion avec le multi-select (comportements contradictoires
      // sur le clic au fond : l'un désélectionne, l'autre trace un
      // rectangle de sélection).
      if (this._multiSelectMode) {
        this._multiSelectMode = false;
        this._multiSelection.clear();
        this._updateMultiSelectBtnState();
        this.refreshSelectionUI();
        this.renderProps();
      }
    }

    this._updateSimpleSelectBtnState();
    this.render(this.store.getState());
  },

  // ----------------------------------------------------------
  // Synchronise l'état visuel du bouton "sélection simple".
  // ----------------------------------------------------------
  _updateSimpleSelectBtnState() {
    const btn = this.container.querySelector('button[data-tool="simple-select"]');
    if (!btn) return;
    btn.classList.toggle('active', !!this._simpleSelectMode);
  },

  // ----------------------------------------------------------
  // Ouvre / ferme le tiroir de navigation entre les pages.
  // Le tiroir s'affiche verticalement à droite de la miniature
  // courante et liste toutes les AUTRES pages du projet.
  // ----------------------------------------------------------
  _togglePagesDrawer() {
    this._pagesDrawerOpen = !this._pagesDrawerOpen;
    this._renderPageThumbnails();

    if (this._pagesDrawerOpen) {
      // Fermeture au clic hors du tiroir et hors du bouton
      setTimeout(() => {
        this._pagesDrawerOutside = (e) => {
          if (this._pagesDrawerEl && this._pagesDrawerEl.contains(e.target)) return;
          if (e.target.closest('.planche-pages-toggle')) return;
          this._pagesDrawerOpen = false;
          this._renderPageThumbnails();
        };
        document.addEventListener('mousedown', this._pagesDrawerOutside);
      }, 0);
    } else {
      if (this._pagesDrawerOutside) {
        document.removeEventListener('mousedown', this._pagesDrawerOutside);
        this._pagesDrawerOutside = null;
      }
    }
  },

  // ----------------------------------------------------------
  // Bascule l'état ouvert/fermé d'un tiroir du panneau Propriétés.
  // drawerId : 'size' | 'contours' | 'stack'
  // ----------------------------------------------------------
  _toggleDrawer(drawerId) {
    if (!(drawerId in this._drawers)) return;
    this._drawers[drawerId] = !this._drawers[drawerId];
    const el = this.container.querySelector(
      `.planche-drawer[data-drawer-id="${drawerId}"]`
    );
    if (el) {
      el.classList.toggle('closed', !this._drawers[drawerId]);
    }
    // Cas spécial : le tiroir "Pile de cases" (id = 'stack') pilote
    // la visibilité des badges de numéro SUR les cases. Quand son état
    // change, il faut redessiner la planche pour créer/retirer les badges
    // immédiatement (sinon ils n'apparaîtraient qu'au prochain render).
    if (drawerId === 'stack') {
      this.render(this.store.getState());
    }
  },

  // ----------------------------------------------------------
  // Synchronise l'état visuel du bouton "sélection multiple".
  // ----------------------------------------------------------
  _updateMultiSelectBtnState() {
    const btn = this.container.querySelector('button[data-tool="multi-select"]');
    if (!btn) return;
    btn.classList.toggle('active', !!this._multiSelectMode);
  },

  // ----------------------------------------------------------
  // Met à jour l'état visuel du bouton "tout cadenasser".
  // Rouge si toutes les cases de la page sont verrouillées,
  // normal sinon (ou pas de cases).
  // ----------------------------------------------------------
  _updateLockAllBtnState() {
    const btn = this.container.querySelector('button[data-tool="lock-all"]');
    if (!btn) return;
    const page = this.store.getCurrentPage();
    if (!page) {
      btn.classList.remove('lock-all-active');
      return;
    }
    const cases = page.cases || [];
    const texts = page.texts || [];
    const allLocked = cases.length > 0 &&
      cases.every(c => c.locked) && texts.every(t => t.locked);
    btn.classList.toggle('lock-all-active', allLocked);

    // Icône SVG monochrome (cadenas fermé / ouvert), à la place de l'emoji.
    btn.innerHTML = allLocked
      ? `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" style="display:block;"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>`
      : `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" style="display:block;"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 9.9-1"/></svg>`;
  },

  // ----------------------------------------------------------
  // Génère une vignette SVG d'une page vide (rectangle simple).
  // ----------------------------------------------------------
  _buildEmptyPagePreviewSvg() {
    const m = 8;
    const W = 100, H = 141;
    const zw = W - 2 * m;
    const zh = H - 2 * m;
    return `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" style="width:100%;height:100%;display:block;">
      <rect x="0" y="0" width="${W}" height="${H}" fill="#f8f8fa" stroke="#dcdce0" stroke-width="0.8"/>
      <rect x="${m}" y="${m}" width="${zw}" height="${zh}" fill="#ffffff" stroke="#1e1e2e" stroke-width="1.2" rx="0.5"/>
    </svg>`;
  },

  // ----------------------------------------------------------
  // Applique une page vide : retire toutes les cases de la page
  // courante. Comportement identique aux templates (_applyGaufrier,
  // _applyStrip3) : confirmation si des cases existent, format
  // appliqué, remplacement.
  // ----------------------------------------------------------
_applyEmptyPage(orientation) {
    this._applyingLayout = true;
    try {
      const page = this.store.getCurrentPage();
      if (!page) return;

      const validCases = (page.cases || []).filter(c => c && c.w > 0 && c.h > 0);
      if (validCases.length > 0) {
        if (!confirm('Cette page contient déjà des cases. Elles seront remplacées par le modèle choisi. Continuer ?')) {
          return;
        }
      }

      // Applique le format (portrait / paysage)
      this._applyPageFormat(orientation || 'portrait');

      this.selectedCaseId = null;
      this.selectedPageTextId = null;
      this.sculptMode = false;

      this.store.update(() => {
        const p = this.store.getCurrentPage();
        if (!p) return;
        p.cases = [];
      });

      this.selectCase(null);
    } finally {
      setTimeout(() => { this._applyingLayout = false; }, 0);
    }
  },


  // ----------------------------------------------------------
  // Génère une vignette SVG d'un gaufrier rows × cols.
  // ----------------------------------------------------------
  _buildLayoutPreviewSvg(rows, cols, type) {
    const m = 8;
    const gap = 4;
    const W = 100, H = 141;
    const zw = W - 2 * m;
    const zh = H - 2 * m;

    let rects = '';

    if (type === 'strip3') {
      const topH = (zh - gap) * 0.6;
      const botH = zh - topH - gap;
      const botW = (zw - gap) / 2;

      rects += `<rect x="${m}" y="${m}" width="${zw}" height="${topH}" fill="#ffffff" stroke="#1e1e2e" stroke-width="1.2" rx="0.5"/>`;
      rects += `<rect x="${m}" y="${m + topH + gap}" width="${botW}" height="${botH}" fill="#ffffff" stroke="#1e1e2e" stroke-width="1.2" rx="0.5"/>`;
      rects += `<rect x="${m + botW + gap}" y="${m + topH + gap}" width="${botW}" height="${botH}" fill="#ffffff" stroke="#1e1e2e" stroke-width="1.2" rx="0.5"/>`;
    } else {
      const cw = (zw - (cols - 1) * gap) / cols;
      const ch = (zh - (rows - 1) * gap) / rows;
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const x = m + c * (cw + gap);
          const y = m + r * (ch + gap);
          rects += `<rect x="${x}" y="${y}" width="${cw}" height="${ch}" fill="#ffffff" stroke="#1e1e2e" stroke-width="1.2" rx="0.5"/>`;
        }
      }
    }

    return `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" style="width:100%;height:100%;display:block;">
      <rect x="0" y="0" width="${W}" height="${H}" fill="#f8f8fa" stroke="#dcdce0" stroke-width="0.8"/>
      ${rects}
    </svg>`;
  },

  // ----------------------------------------------------------
  // Change le format de la page courante (portrait / paysage).
  // A4 : portrait 21×29.7, paysage 29.7×21.
  // ----------------------------------------------------------
  _applyPageFormat(orientation) {
    const page = this.store.getCurrentPage();
    if (!page) return;
    const targetW = orientation === 'paysage' ? 29.7 : 21;
    const targetH = orientation === 'paysage' ? 21 : 29.7;
    if (page.widthCm === targetW && page.heightCm === targetH && page.orientation === orientation) {
      return;
    }
    const prevFlag = this._applyingLayout;
    this._applyingLayout = true;
    this.store.update(() => {
      const p = this.store.getCurrentPage();
      if (!p) return;
      p.orientation = orientation;
      p.widthCm = targetW;
      p.heightCm = targetH;
    });
    setTimeout(() => { this._applyingLayout = prevFlag; }, 0);
  },

  // ----------------------------------------------------------
  // Prévisualisation "propre" de la page courante :
  // - sans marges grises ni traits de marge
  // - sans poignées de sélection ni boutons flottants (✏️, 🔒)
  // - fond blanc opaque
  // Modal plein écran avec :
  //   - navigation entre les pages (◀ ▶)
  //   - zoom (boutons + / −, Ctrl+molette)
  //   - bouton Exporter (PDF actif, PNG désactivé pour l'instant)
  // ----------------------------------------------------------
  async _openPagePreview(startPageId) {
    document.querySelectorAll('.planche-preview-backdrop').forEach(el => el.remove());

    const state = this.store.getState();
    const pages = [...(state.pages || [])].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    if (!pages.length) return;

    const originalPageId = state.currentPageId;
    let displayedPageId = startPageId || originalPageId;
    let previewZoom = 1;
    let previewAutoFit = true;   // mode "ajuster à la fenêtre" actif au départ

    const findPage = (id) => pages.find(p => p.id === id);
    const getIndex = (id) => pages.findIndex(p => p.id === id);

    const initialPage = findPage(displayedPageId);
    if (!initialPage) return;

    // --- Backdrop ---
    const backdrop = document.createElement('div');
    backdrop.className = 'planche-preview-backdrop';

    // --- Barre d'actions ---
    const actions = document.createElement('div');
    actions.className = 'planche-preview-actions';

    // Navigation
    const navGroup = document.createElement('div');
    navGroup.className = 'planche-preview-group';

    const prevBtn = document.createElement('button');
    prevBtn.className = 'planche-preview-btn';
    prevBtn.textContent = '◀';
    prevBtn.title = 'Page précédente';

    const pageLabel = document.createElement('span');
    pageLabel.className = 'planche-preview-page-label';

    const nextBtn = document.createElement('button');
    nextBtn.className = 'planche-preview-btn';
    nextBtn.textContent = '▶';
    nextBtn.title = 'Page suivante';

    navGroup.appendChild(prevBtn);
    navGroup.appendChild(pageLabel);
    navGroup.appendChild(nextBtn);

    // Zoom
    const zoomGroup = document.createElement('div');
    zoomGroup.className = 'planche-preview-group';

    const zoomOutBtn = document.createElement('button');
    zoomOutBtn.className = 'planche-preview-btn';
    zoomOutBtn.textContent = '−';
    zoomOutBtn.title = 'Zoom arrière';

    const zoomLabel = document.createElement('span');
    zoomLabel.className = 'planche-preview-zoom-label';
    zoomLabel.textContent = '100 %';

    const zoomInBtn = document.createElement('button');
    zoomInBtn.className = 'planche-preview-btn';
    zoomInBtn.textContent = '+';
    zoomInBtn.title = 'Zoom avant';

    const zoomFitBtn = document.createElement('button');
    zoomFitBtn.className = 'planche-preview-btn';
    zoomFitBtn.textContent = '⤢';
    zoomFitBtn.title = 'Ajuster à la fenêtre';

    zoomGroup.appendChild(zoomOutBtn);
    zoomGroup.appendChild(zoomLabel);
    zoomGroup.appendChild(zoomInBtn);
    zoomGroup.appendChild(zoomFitBtn);

    // Export + fermeture
    const rightGroup = document.createElement('div');
    rightGroup.className = 'planche-preview-group';

    const exportBtn = document.createElement('button');
    exportBtn.className = 'planche-preview-btn planche-preview-btn-primary';
    exportBtn.textContent = '📤 Exporter';
    exportBtn.title = 'Exporter la page';

    const closeBtn = document.createElement('button');
    closeBtn.className = 'planche-preview-close';
    closeBtn.textContent = '✕';
    closeBtn.title = 'Fermer (Échap)';

    rightGroup.appendChild(exportBtn);
    rightGroup.appendChild(closeBtn);

    actions.appendChild(navGroup);
    actions.appendChild(zoomGroup);
    actions.appendChild(rightGroup);

    // --- Zone scrollable contenant la page ---
    const scrollContainer = document.createElement('div');
    scrollContainer.className = 'planche-preview-scroll';

    const wrap = document.createElement('div');
    wrap.className = 'planche-preview-wrap';
    scrollContainer.appendChild(wrap);

    backdrop.appendChild(actions);
    backdrop.appendChild(scrollContainer);
    document.body.appendChild(backdrop);

    // --- Construit le SVG propre de la page affichée ---
    const buildCleanSvgFromDom = () => {
      const page = findPage(displayedPageId);
      if (!page) return null;

      let pageW, pageH;
      const cur = this.store.getCurrentPage();
      if (cur && cur.id === displayedPageId) {
        const p = this.store.getPagePx();
        pageW = p.width;
        pageH = p.height;
      } else {
        const res = page.resolution || 200;
        pageW = Math.round((page.widthCm * res) / 2.54);
        pageH = Math.round((page.heightCm * res) / 2.54);
      }

      const cloneSvg = this.svgLayer.cloneNode(true);
      // Retire les éléments d'UI ET la hitbox invisible des cases
      // (.planche-case-hit). Sans les styles CSS de planche.css, cette
      // hitbox devient NOIRE et recouvre tout le contenu dans la
      // fenêtre d'impression !
      cloneSvg.querySelectorAll(
        '.planche-handles-group, ' +
        '.planche-vertices-group, ' +
        '.planche-add-point-cursor-group, ' +
        '.planche-page-text-selection, ' +
        '.planche-open-comp-btn, ' +
        '.planche-lock-btn, ' +
        '.planche-page-text-lock-btn, ' +
        '.planche-case-hit, ' +
        '.planche-case-number-badge'
      ).forEach(el => el.remove());
      cloneSvg.querySelectorAll('.planche-case-g.selected').forEach(el => {
        el.classList.remove('selected');
      });

      // Injecte un <style> dans le SVG : les règles CSS critiques
      // ne sont pas chargées dans la fenêtre d'impression isolée.
      // Sans ça, .planche-case-path (fill: transparent en CSS) devient
      // noir par défaut.
      //
      // On inclut vector-effect: non-scaling-stroke pour que
      // l'épaisseur du trait reste constante, quel que soit le
      // média de rendu (écran, impression, PDF). Sans cette
      // règle, le trait est mis à l'échelle par le ratio
      // d'impression (210mm / 1653px = ~0.48) et paraît
      // beaucoup plus fin.
      const styleEl = document.createElementNS(SVG_NS, 'style');
      styleEl.textContent = `
        .planche-case-path { fill: none; stroke-linejoin: round; }
        .planche-case-path-2 { fill: none; }
        .planche-case-hit { display: none; }
        foreignObject { overflow: visible; }
      `;

      // Ajuste l'épaisseur du trait pour l'export.
      // vector-effect n'étant pas honoré par le moteur PDF,
      // on compense manuellement par un facteur.
      // EXPORT_STROKE_FACTOR : à calibrer visuellement
      // (0.5 = trait deux fois plus fin, 1.0 = inchangé,
      //  2.0 = trait deux fois plus épais).
      const EXPORT_STROKE_FACTOR = 0.5;
      cloneSvg.querySelectorAll('.planche-case-path, .planche-case-path-2').forEach(p => {
        const sw = parseFloat(p.getAttribute('stroke-width') || 2);
        p.setAttribute('stroke-width', (sw * EXPORT_STROKE_FACTOR).toFixed(2));
      });

      // Fond blanc
      const bgRect = document.createElementNS(SVG_NS, 'rect');
      bgRect.setAttribute('x', 0);
      bgRect.setAttribute('y', 0);
      bgRect.setAttribute('width', pageW);
      bgRect.setAttribute('height', pageH);
      bgRect.setAttribute('fill', '#ffffff');

      // Insère style + rect au tout début
      cloneSvg.insertBefore(bgRect, cloneSvg.firstChild);
      cloneSvg.insertBefore(styleEl, cloneSvg.firstChild);

      cloneSvg.setAttribute('xmlns', SVG_NS);
      cloneSvg.setAttribute('viewBox', `0 0 ${pageW} ${pageH}`);
      cloneSvg.removeAttribute('class');
      cloneSvg.removeAttribute('style');
      cloneSvg.style.display = 'block';
      cloneSvg.style.width = '100%';
      cloneSvg.style.height = '100%';

      return { svg: cloneSvg, width: pageW, height: pageH };
    };

    // --- Calcule le zoom qui fait tenir la page dans le conteneur ---
    const computeFitZoom = (pageW, pageH) => {
      const style = getComputedStyle(scrollContainer);
      const padX = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
      const padY = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
      const availW = scrollContainer.clientWidth - padX;
      const availH = scrollContainer.clientHeight - padY;
      if (availW <= 0 || availH <= 0) return 1;
      return Math.min(availW / pageW, availH / pageH, 1);
    };

    // --- Applique le zoom en modifiant width/height du wrap ---
    // (plus fiable que transform: scale pour le scroll)
    let currentPageDims = { w: 0, h: 0 };
    const applyZoomAndSize = () => {
      const w = currentPageDims.w * previewZoom;
      const h = currentPageDims.h * previewZoom;
      wrap.style.width = w + 'px';
      wrap.style.height = h + 'px';
      zoomLabel.textContent = Math.round(previewZoom * 100) + ' %';
    };

    // --- (Re)construit l'affichage de la page courante ---
    const refreshPageDisplay = async () => {
      // Bascule la page courante du store si besoin (invisible, fond noir)
      const currentId = this.store.getState().currentPageId;
      if (currentId !== displayedPageId) {
        const P = (await import('../core/persistence.js')).Persistence;
        await P.openPage(displayedPageId);
        await new Promise(r => requestAnimationFrame(() => r()));
      }

      const clean = buildCleanSvgFromDom();
      if (!clean) return;

      currentPageDims = { w: clean.width, h: clean.height };

      // Pose le SVG (le wrap sera dimensionné par applyZoomAndSize)
      wrap.innerHTML = '';
      wrap.appendChild(clean.svg);

      // Si auto-fit, calcule le zoom qui fait tenir la page
      if (previewAutoFit) {
        // Attendre un frame pour que le conteneur ait ses dimensions réelles
        await new Promise(r => requestAnimationFrame(() => r()));
        previewZoom = computeFitZoom(clean.width, clean.height);
      }

      applyZoomAndSize();

      // Met à jour navigation
      const idx = getIndex(displayedPageId);
      pageLabel.textContent = `Page ${idx + 1} / ${pages.length}`;
      prevBtn.disabled = (idx <= 0);
      nextBtn.disabled = (idx >= pages.length - 1);

      // Recentre au milieu (utile si zoom > fit)
      requestAnimationFrame(() => {
        scrollContainer.scrollLeft = (scrollContainer.scrollWidth - scrollContainer.clientWidth) / 2;
        scrollContainer.scrollTop = (scrollContainer.scrollHeight - scrollContainer.clientHeight) / 2;
      });
    };

    // --- Zoom manuel (désactive l'auto-fit) ---
    const setZoomManual = (newZoom) => {
      newZoom = Math.max(0.1, Math.min(4, newZoom));
      if (newZoom === previewZoom) return;
      previewZoom = newZoom;
      previewAutoFit = false;
      applyZoomAndSize();
      requestAnimationFrame(() => {
        scrollContainer.scrollLeft = (scrollContainer.scrollWidth - scrollContainer.clientWidth) / 2;
        scrollContainer.scrollTop = (scrollContainer.scrollHeight - scrollContainer.clientHeight) / 2;
      });
    };

    // --- Bouton "Ajuster" (réactive l'auto-fit) ---
    const fitToWindow = () => {
      previewAutoFit = true;
      previewZoom = computeFitZoom(currentPageDims.w, currentPageDims.h);
      applyZoomAndSize();
      scrollContainer.scrollLeft = 0;
      scrollContainer.scrollTop = 0;
    };

    zoomInBtn.addEventListener('click', () => setZoomManual(previewZoom * 1.2));
    zoomOutBtn.addEventListener('click', () => setZoomManual(previewZoom / 1.2));
    zoomFitBtn.addEventListener('click', fitToWindow);

    // Ctrl+molette = zoom
    scrollContainer.addEventListener('wheel', (e) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.1 : 1 / 1.1;
      setZoomManual(previewZoom * factor);
    }, { passive: false });

    // --- Re-ajuste au redimensionnement de la fenêtre ---
    const onResize = () => {
      if (!previewAutoFit) return;
      previewZoom = computeFitZoom(currentPageDims.w, currentPageDims.h);
      applyZoomAndSize();
    };
    window.addEventListener('resize', onResize);

    // --- Navigation entre pages ---
    prevBtn.addEventListener('click', () => {
      const idx = getIndex(displayedPageId);
      if (idx <= 0) return;
      displayedPageId = pages[idx - 1].id;
      refreshPageDisplay();
    });
    nextBtn.addEventListener('click', () => {
      const idx = getIndex(displayedPageId);
      if (idx >= pages.length - 1) return;
      displayedPageId = pages[idx + 1].id;
      refreshPageDisplay();
    });

    // --- Export ---
    exportBtn.addEventListener('click', () => {
      this._openExportDialog(() => {
        const clean = buildCleanSvgFromDom();
        return clean;
      });
    });

    // --- Fermeture ---
    let closing = false;
    const close = async () => {
      if (closing) return;
      closing = true;
      backdrop.remove();
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onResize);

      const currentId = this.store.getState().currentPageId;
      if (currentId !== originalPageId) {
        const P = (await import('../core/persistence.js')).Persistence;
        await P.openPage(originalPageId);
      }

      // Force un re-render complet de la planche pour restaurer les
      // poignées de sélection (perdues parfois après la navigation
      // entre pages dans la preview).
      this.render(this.store.getState());
      this.refreshSelectionUI();
    };
    const onKey = (e) => {
      if (e.key === 'Escape') { close(); return; }
      if (e.key === 'ArrowLeft') { prevBtn.click(); return; }
      if (e.key === 'ArrowRight') { nextBtn.click(); return; }
    };
    closeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      close();
    });
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) close();
    });
    window.addEventListener('keydown', onKey);

    // --- Premier affichage ---
    await refreshPageDisplay();
  },

  // ----------------------------------------------------------
  // Fenêtre de choix du format d'export.
  // - PDF (actif) : impression native → l'utilisateur choisit "PDF"
  // - PNG (désactivé pour l'instant)
  // ----------------------------------------------------------
  _openExportDialog(getCleanSvg) {
    // Ferme une éventuelle modale de choix déjà ouverte
    document.querySelectorAll('.planche-export-backdrop').forEach(el => el.remove());

    const backdrop = document.createElement('div');
    backdrop.className = 'planche-export-backdrop';

    const box = document.createElement('div');
    box.className = 'planche-export-box';

    box.innerHTML = `
      <h3>Exporter la page</h3>
      <div class="planche-export-options">
        <button class="planche-export-option" data-format="pdf">
          <span class="planche-export-icon">📄</span>
          <span class="planche-export-label">
            <strong>PDF — page courante</strong>
            <small>Uniquement la page affichée</small>
          </span>
        </button>
        <button class="planche-export-option" data-format="pdf-all">
          <span class="planche-export-icon">📚</span>
          <span class="planche-export-label">
            <strong>PDF — toutes les pages</strong>
            <small>Toutes les pages du projet dans un seul document</small>
          </span>
        </button>
        <button class="planche-export-option" data-format="png" disabled>
          <span class="planche-export-icon">🖼</span>
          <span class="planche-export-label">
            <strong>PNG</strong>
            <small>Bientôt disponible</small>
          </span>
        </button>
      </div>
      <div class="planche-export-actions">
        <button class="planche-export-cancel">Annuler</button>
      </div>
    `;

    backdrop.appendChild(box);
    document.body.appendChild(backdrop);

    const close = () => {
      backdrop.remove();
      window.removeEventListener('keydown', onKey);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') close();
    };
    window.addEventListener('keydown', onKey);

    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) close();
    });
    box.querySelector('.planche-export-cancel').addEventListener('click', close);

    box.querySelector('[data-format="pdf"]').addEventListener('click', async () => {
      const clean = getCleanSvg();
      if (!clean) { close(); return; }
      close();
      await this._printPreviewSvg(clean.svg, clean.width, clean.height);
    });

    box.querySelector('[data-format="pdf-all"]').addEventListener('click', async () => {
      close();
      await this._printAllPages();
    });

    // PNG : bouton désactivé, aucun handler
  },

  // ----------------------------------------------------------
  // Imprime un SVG (page) via une fenêtre dédiée.
  // L'utilisateur choisit "Enregistrer en PDF" dans la boîte
  // d'impression pour obtenir un PDF, ou imprime sur papier.
  // ----------------------------------------------------------
  // ----------------------------------------------------------
  // Convertit toutes les <image href="blob:..."> d'un SVG en
  // <image href="data:..."> (base64 inline). Nécessaire avant
  // toute sérialisation qui sort du contexte de la page (impression,
  // ouverture dans une nouvelle fenêtre, téléchargement).
  // Sans ça, le nouveau contexte ne peut pas recharger les blob URLs
  // et le navigateur affiche du noir à la place des images.
  // ----------------------------------------------------------
  async _inlineImagesInSvg(svgEl) {
    const images = Array.from(svgEl.querySelectorAll('image'));
    await Promise.all(images.map(async (img) => {
      const href = img.getAttribute('href')
                || img.getAttributeNS('http://www.w3.org/1999/xlink', 'href');
      if (!href) return;
      if (href.startsWith('data:')) return;   // déjà inline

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
        console.warn('[planche] impossible d\'inliner l\'image', href, e);
      }
    }));
  },

  // ----------------------------------------------------------
  // Imprime un SVG (page) via une fenêtre dédiée.
  // Inline d'abord les images pour que le PDF soit complet.
  // ----------------------------------------------------------
  async _printPreviewSvg(svgEl, pageW, pageH) {
    // 1. Inline les images en data URL
    await this._inlineImagesInSvg(svgEl);

    // 2. Retire les filtres CSS sur les images
    svgEl.querySelectorAll('image').forEach(img => {
      if (img.style && img.style.filter) img.style.filter = '';
      img.removeAttribute('filter');
    });

    // 3. Ajoute le namespace xlink sur la racine
    svgEl.setAttribute('xmlns:xlink', 'http://www.w3.org/1999/xlink');

    const orientation = pageW > pageH ? 'landscape' : 'portrait';

    // 4. Clone le SVG et RENOMME tous ses IDs pour éviter les conflits
    //    avec les autres SVG du document (original, preview). Sans ça,
    //    les clip-path/filter référencés par url(#...) résolvent vers
    //    un SVG qui sera caché par @media print → clip non appliqué →
    //    les images débordent des cases.
    const clonedSvg = svgEl.cloneNode(true);

    const idMap = new Map();
    clonedSvg.querySelectorAll('[id]').forEach(el => {
      const oldId = el.getAttribute('id');
      if (!oldId) return;
      const newId = 'print-' + oldId + '-' + Math.random().toString(36).slice(2, 8);
      idMap.set(oldId, newId);
      el.setAttribute('id', newId);
    });

    // 5. Remplace les références url(#oldId) → url(#newId)
    if (idMap.size > 0) {
      const urlRegex = /url\(#([^)]+)\)/g;
      const rewriteStr = (str) => str.replace(urlRegex, (m, id) => {
        const newId = idMap.get(id);
        return newId ? `url(#${newId})` : m;
      });

      clonedSvg.querySelectorAll('*').forEach(el => {
        // Attributs standards qui acceptent url(#...)
        ['clip-path', 'filter', 'mask',
         'marker-start', 'marker-mid', 'marker-end',
         'fill', 'stroke'].forEach(attr => {
          const val = el.getAttribute(attr);
          if (val && val.includes('url(#')) {
            el.setAttribute(attr, rewriteStr(val));
          }
        });

        // Attribut style (inline CSS)
        const style = el.getAttribute('style');
        if (style && style.includes('url(#')) {
          el.setAttribute('style', rewriteStr(style));
        }

        // href / xlink:href qui pointent vers un ID (cas <use href="#id">)
        const href = el.getAttribute('href');
        if (href && href.startsWith('#')) {
          const newId = idMap.get(href.slice(1));
          if (newId) el.setAttribute('href', '#' + newId);
        }
        const xlinkHref = el.getAttributeNS('http://www.w3.org/1999/xlink', 'href');
        if (xlinkHref && xlinkHref.startsWith('#')) {
          const newId = idMap.get(xlinkHref.slice(1));
          if (newId) el.setAttributeNS('http://www.w3.org/1999/xlink', 'href', '#' + newId);
        }
      });
    }

    // 6. Conteneur caché dans le document principal
    const printContainer = document.createElement('div');
    printContainer.id = 'planche-print-container';
    printContainer.appendChild(clonedSvg);
    printContainer.style.cssText = `
      position: fixed;
      left: -99999px;
      top: 0;
      width: 1px;
      height: 1px;
      overflow: hidden;
      pointer-events: none;
    `;
    document.body.appendChild(printContainer);

    // 7. Style d'impression : ne garde QUE le conteneur visible
    const printStyle = document.createElement('style');
    printStyle.id = 'planche-print-style';
    printStyle.textContent = `
      @media print {
        @page { size: A4 ${orientation}; margin: 0; }
        html, body { margin: 0 !important; padding: 0 !important; background: #fff !important; }
        body > *:not(#planche-print-container) { display: none !important; }
        #planche-print-container {
          position: static !important;
          left: 0 !important;
          top: 0 !important;
          width: ${orientation === 'portrait' ? '210mm' : '297mm'} !important;
          height: ${orientation === 'portrait' ? '297mm' : '210mm'} !important;
          overflow: visible !important;
          background: #fff !important;
        }
        #planche-print-container svg {
          width: 100% !important;
          height: 100% !important;
          display: block !important;
        }
      }
    `;
    document.head.appendChild(printStyle);

    // 8. Attend que toutes les images soient décodées
    const images = Array.from(printContainer.querySelectorAll('image'));
    console.log(`[planche] print : attente de ${images.length} image(s)`);
    await Promise.all(images.map(img => {
      const h = img.getAttribute('href')
             || img.getAttributeNS('http://www.w3.org/1999/xlink', 'href');
      if (!h) return Promise.resolve();
      return new Promise((resolve) => {
        const testImg = new Image();
        testImg.onload = () => resolve();
        testImg.onerror = () => {
          console.warn('[planche] print : image non décodable');
          resolve();
        };
        testImg.src = h;
      });
    }));

    // 9. Laisse le layout se poser
    await new Promise(r => requestAnimationFrame(() => r()));
    await new Promise(r => setTimeout(r, 200));

    // 10. Impression native
    window.print();

    // 11. Nettoyage
    setTimeout(() => {
      printContainer.remove();
      printStyle.remove();
    }, 1500);
  },
  
  // ----------------------------------------------------------
  // Export PDF multi-pages : parcourt toutes les pages du projet,
  // capture un SVG propre pour chacune, inline les images, renomme
  // les IDs (pour éviter les collisions), et génère UN document
  // HTML avec tous les SVG séparés par page-break-after.
  // ----------------------------------------------------------
   async _printAllPages() {
    const state = this.store.getState();
    const pages = [...(state.pages || [])].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    if (!pages.length) return;

    const originalPageId = state.currentPageId;

    // Overlay de chargement (le temps de parcourir toutes les pages)
    const loading = document.createElement('div');
    loading.style.cssText = `
      position: fixed;
      inset: 0;
      background: rgba(0,0,0,0.75);
      color: white;
      z-index: 5000;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      font-family: system-ui, sans-serif;
      font-size: 15px;
      gap: 12px;
    `;
    const spinner = document.createElement('div');
    spinner.textContent = '⏳';
    spinner.style.fontSize = '32px';
    const label = document.createElement('div');
    label.textContent = 'Préparation de l\'export…';
    loading.appendChild(spinner);
    loading.appendChild(label);
    document.body.appendChild(loading);

    try {
      const P = (await import('../core/persistence.js')).Persistence;
      const allSvgs = [];

      for (let i = 0; i < pages.length; i++) {
        const page = pages[i];
        label.textContent = `Préparation de l'export… (${i + 1}/${pages.length})`;

        if (this.store.getState().currentPageId !== page.id) {
          await P.openPage(page.id);
          await new Promise(r => requestAnimationFrame(() => r()));
          await new Promise(r => requestAnimationFrame(() => r()));
          await new Promise(r => setTimeout(r, 80));
        }

        const clean = this._buildCleanSvgForPage(page);
        if (!clean) continue;

        await this._inlineImagesInSvg(clean.svg);
        clean.svg.querySelectorAll('image').forEach(img => {
          if (img.style && img.style.filter) img.style.filter = '';
          img.removeAttribute('filter');
        });

        const renamed = this._renameSvgIds(clean.svg, 'page' + i);
        allSvgs.push({ svg: renamed, width: clean.width, height: clean.height });
      }

      // Restaure la page d'origine
      if (this.store.getState().currentPageId !== originalPageId) {
        await P.openPage(originalPageId);
      }

      if (!allSvgs.length) {
        loading.remove();
        return;
      }

      // Détecte l'orientation à partir de la première page
      const firstPage = allSvgs[0];
      const firstOrient = firstPage.width > firstPage.height ? 'landscape' : 'portrait';

      // Conteneur caché, dans le document principal (comme le mono-page)
      const container = document.createElement('div');
      container.id = 'planche-print-multi-container';
      container.style.cssText = `
        position: fixed;
        left: -99999px;
        top: 0;
        width: 1px;
        height: 1px;
        overflow: hidden;
        pointer-events: none;
      `;

      // Pour chaque page, crée un <div class="planche-print-page">
      // et y ajoute le SVG
      for (const s of allSvgs) {
        const pageDiv = document.createElement('div');
        pageDiv.className = 'planche-print-page';
        pageDiv.appendChild(s.svg);
        container.appendChild(pageDiv);
      }
      document.body.appendChild(container);

      // Style d'impression
      const printStyle = document.createElement('style');
      printStyle.id = 'planche-print-multi-style';
      printStyle.textContent = `
        @media print {
          @page { size: A4 ${firstOrient}; margin: 0; }
          html, body { margin: 0 !important; padding: 0 !important; background: #fff !important; }
          body > *:not(#planche-print-multi-container) { display: none !important; }
          #planche-print-multi-container {
            position: static !important;
            left: 0 !important;
            top: 0 !important;
            width: auto !important;
            height: auto !important;
            overflow: visible !important;
            background: #fff !important;
          }
          .planche-print-page {
            width: ${firstOrient === 'portrait' ? '210mm' : '297mm'};
            height: ${firstOrient === 'portrait' ? '297mm' : '210mm'};
            page-break-after: always;
            page-break-inside: avoid;
            overflow: hidden;
          }
          .planche-print-page:last-child {
            page-break-after: auto;
          }
          .planche-print-page svg {
            width: 100% !important;
            height: 100% !important;
            display: block !important;
          }
        }
      `;
      document.head.appendChild(printStyle);

      // Attend que toutes les images soient décodées
      const images = Array.from(container.querySelectorAll('image'));
      console.log(`[planche] print multi : attente de ${images.length} image(s)`);
      await Promise.all(images.map(img => {
        const h = img.getAttribute('href')
               || img.getAttributeNS('http://www.w3.org/1999/xlink', 'href');
        if (!h) return Promise.resolve();
        return new Promise((resolve) => {
          const testImg = new Image();
          testImg.onload = () => resolve();
          testImg.onerror = () => resolve();
          testImg.src = h;
        });
      }));

      // Laisse le layout se poser
      await new Promise(r => requestAnimationFrame(() => r()));
      await new Promise(r => setTimeout(r, 300));

      // Impression native (page principale)
      window.print();

      // Nettoyage
      setTimeout(() => {
        container.remove();
        printStyle.remove();
      }, 1500);

    } catch (err) {
      console.error('[planche] erreur export multi-pages', err);
      loading.remove();
      this.showToast("Erreur export : " + err.message);
    } finally {
      setTimeout(() => loading.remove(), 1800);
    }
  },
  // ----------------------------------------------------------
  // Construit un SVG propre pour une page donnée (page déjà affichée
  // dans this.svgLayer au moment de l'appel).
  // ----------------------------------------------------------
  _buildCleanSvgForPage(page) {
    if (!page) return null;

    let pageW, pageH;
    const cur = this.store.getCurrentPage();
    if (cur && cur.id === page.id) {
      const p = this.store.getPagePx();
      pageW = p.width;
      pageH = p.height;
    } else {
      const res = page.resolution || 200;
      pageW = Math.round((page.widthCm * res) / 2.54);
      pageH = Math.round((page.heightCm * res) / 2.54);
    }

    const cloneSvg = this.svgLayer.cloneNode(true);
    cloneSvg.querySelectorAll(
      '.planche-handles-group, ' +
      '.planche-vertices-group, ' +
      '.planche-add-point-cursor-group, ' +
      '.planche-page-text-selection, ' +
      '.planche-open-comp-btn, ' +
      '.planche-lock-btn, ' +
      '.planche-page-text-lock-btn, ' +
      '.planche-case-hit, ' +
      '.planche-radius-dot, ' +
      '.planche-case-number-badge'
    ).forEach(el => el.remove());

    cloneSvg.querySelectorAll('.planche-case-g.selected, .planche-case-g.multi-selected').forEach(el => {
      el.classList.remove('selected');
      el.classList.remove('multi-selected');
    });

    const styleEl = document.createElementNS(SVG_NS, 'style');
    styleEl.textContent = `
      .planche-case-path { fill: none; stroke-linejoin: round; }
      .planche-case-path-2 { fill: none; }
      .planche-case-hit { display: none; }
      foreignObject { overflow: visible; }
    `;

    // Ajuste l'épaisseur du trait pour l'export (même logique
    // que dans buildCleanSvgFromDom).
    const EXPORT_STROKE_FACTOR = 0.25;
    cloneSvg.querySelectorAll('.planche-case-path, .planche-case-path-2').forEach(p => {
      const sw = parseFloat(p.getAttribute('stroke-width') || 2);
      p.setAttribute('stroke-width', (sw * EXPORT_STROKE_FACTOR).toFixed(2));
    });

    const bgRect = document.createElementNS(SVG_NS, 'rect');
    bgRect.setAttribute('x', 0);
    bgRect.setAttribute('y', 0);
    bgRect.setAttribute('width', pageW);
    bgRect.setAttribute('height', pageH);
    bgRect.setAttribute('fill', '#ffffff');

    cloneSvg.insertBefore(bgRect, cloneSvg.firstChild);
    cloneSvg.insertBefore(styleEl, cloneSvg.firstChild);

     cloneSvg.setAttribute('xmlns', SVG_NS);
    cloneSvg.setAttribute('xmlns:xlink', 'http://www.w3.org/1999/xlink');
    cloneSvg.setAttribute('viewBox', `0 0 ${pageW} ${pageH}`);
    cloneSvg.removeAttribute('class');
    cloneSvg.removeAttribute('style');
    cloneSvg.style.display = 'block';
    cloneSvg.style.width = '100%';
    cloneSvg.style.height = '100%';

    return { svg: cloneSvg, width: pageW, height: pageH };
  },

  // ----------------------------------------------------------
  // Clone un SVG et renomme TOUS ses IDs avec un préfixe unique,
  // en réécrivant les références url(#oldId) et href="#oldId".
  // Utilisé pour le multi-pages (chaque SVG doit avoir ses IDs
  // uniques dans le document d'impression global).
  // ----------------------------------------------------------
  _renameSvgIds(svgEl, prefix) {
    const clonedSvg = svgEl.cloneNode(true);
    const idMap = new Map();

    clonedSvg.querySelectorAll('[id]').forEach(el => {
      const oldId = el.getAttribute('id');
      if (!oldId) return;
      const newId = prefix + '-' + oldId + '-' + Math.random().toString(36).slice(2, 6);
      idMap.set(oldId, newId);
      el.setAttribute('id', newId);
    });

    if (idMap.size > 0) {
      const urlRegex = /url\(#([^)]+)\)/g;
      const rewriteStr = (str) => str.replace(urlRegex, (m, id) => {
        const newId = idMap.get(id);
        return newId ? `url(#${newId})` : m;
      });

      clonedSvg.querySelectorAll('*').forEach(el => {
        ['clip-path', 'filter', 'mask',
         'marker-start', 'marker-mid', 'marker-end',
         'fill', 'stroke'].forEach(attr => {
          const val = el.getAttribute(attr);
          if (val && val.includes('url(#')) {
            el.setAttribute(attr, rewriteStr(val));
          }
        });

        const style = el.getAttribute('style');
        if (style && style.includes('url(#')) {
          el.setAttribute('style', rewriteStr(style));
        }

        const href = el.getAttribute('href');
        if (href && href.startsWith('#')) {
          const newId = idMap.get(href.slice(1));
          if (newId) el.setAttribute('href', '#' + newId);
        }
        const xlinkHref = el.getAttributeNS('http://www.w3.org/1999/xlink', 'href');
        if (xlinkHref && xlinkHref.startsWith('#')) {
          const newId = idMap.get(xlinkHref.slice(1));
          if (newId) el.setAttributeNS('http://www.w3.org/1999/xlink', 'href', '#' + newId);
        }
      });
    }

    return clonedSvg;
  },
  
  
  // ----------------------------------------------------------
  // Ouvre la modale de choix de mise en page.
  // ----------------------------------------------------------
  _openLayoutsModal() {
    // Garde-fou : si on est en train de charger une histoire, la modal
    // ne doit JAMAIS s'ouvrir (empêche le clignotement au chargement).
    if (window.__suppressLayoutsModal) return;

    document.querySelectorAll('.planche-layouts-backdrop').forEach(el => el.remove());

    const backdrop = document.createElement('div');
    backdrop.className = 'planche-layouts-backdrop';
    backdrop.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.65);z-index:2500;display:flex;align-items:center;justify-content:center;';

    const modal = document.createElement('div');
    modal.style.cssText = 'background:#fff;border-radius:10px;max-width:780px;width:90vw;max-height:85vh;display:flex;flex-direction:column;overflow:hidden;box-shadow:0 8px 32px rgba(0,0,0,0.4);';

    backdrop.appendChild(modal);
    document.body.appendChild(backdrop);

    const close = () => {
      // Utilise le helper global (défini dans app.js) pour un fondu sortant
      const doClose = () => {
        backdrop.remove();
        if (this._layoutsEscHandler) {
          window.removeEventListener('keydown', this._layoutsEscHandler);
          this._layoutsEscHandler = null;
        }
      };
      if (typeof window.__closeModalAnimated === 'function') {
        window.__closeModalAnimated(backdrop, doClose);
      } else {
        doClose();
      }
    };

    this._layoutsEscHandler = (e) => {
      if (e.key === 'Escape') close();
    };
    window.addEventListener('keydown', this._layoutsEscHandler);

    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) close();
    });

    // --- Étape 1 : format ---
    const showStep1 = () => {
      modal.innerHTML = `
        <div style="display:flex;align-items:center;justify-content:space-between;padding:14px 18px;border-bottom:1px solid #ececef;">
          <h3 style="font-size:16px;color:#1e1e2e;margin:0;">Format de la page</h3>
          <button class="planche-layouts-close" style="width:28px;height:28px;background:#f0f0f3;color:#1e1e2e;border:1px solid #dcdce0;border-radius:6px;cursor:pointer;font-size:14px;">✕</button>
        </div>
        <div style="flex:1;padding:24px;display:grid;grid-template-columns:1fr 1fr;gap:16px;">
          <button data-format="portrait" style="background:#fff;border:1px solid #dcdce0;border-radius:8px;padding:20px;cursor:pointer;text-align:center;display:flex;flex-direction:column;gap:12px;align-items:center;">
            <div style="width:100px;height:141px;background:#f8f8fa;border:1px solid #dcdce0;border-radius:4px;display:flex;align-items:center;justify-content:center;">
              <svg viewBox="0 0 100 141" preserveAspectRatio="xMidYMid meet" style="width:100%;height:100%;display:block;">
                <rect x="0" y="0" width="100" height="141" fill="#ffffff" stroke="#1e1e2e" stroke-width="0.8"/>
              </svg>
            </div>
            <span style="font-size:14px;color:#1e1e2e;font-weight:600;">Portrait</span>
            <span style="font-size:11px;color:#888;">21 × 29,7 cm</span>
          </button>
          <button data-format="paysage" style="background:#fff;border:1px solid #dcdce0;border-radius:8px;padding:20px;cursor:pointer;text-align:center;display:flex;flex-direction:column;gap:12px;align-items:center;">
            <div style="width:141px;height:100px;background:#f8f8fa;border:1px solid #dcdce0;border-radius:4px;display:flex;align-items:center;justify-content:center;">
              <svg viewBox="0 0 141 100" preserveAspectRatio="xMidYMid meet" style="width:100%;height:100%;display:block;">
                <rect x="0" y="0" width="141" height="100" fill="#ffffff" stroke="#1e1e2e" stroke-width="0.8"/>
              </svg>
            </div>
            <span style="font-size:14px;color:#1e1e2e;font-weight:600;">Paysage</span>
            <span style="font-size:11px;color:#888;">29,7 × 21 cm</span>
          </button>
        </div>
      `;
      modal.querySelector('.planche-layouts-close').addEventListener('click', close);
      modal.querySelectorAll('[data-format]').forEach(btn => {
        btn.addEventListener('mouseenter', () => {
          btn.style.borderColor = '#3b82f6';
          btn.style.boxShadow = '0 2px 8px rgba(59,130,246,0.2)';
        });
        btn.addEventListener('mouseleave', () => {
          btn.style.borderColor = '#dcdce0';
          btn.style.boxShadow = 'none';
        });
        btn.addEventListener('click', () => showStep2(btn.dataset.format));
      });
    };

    // --- Étape 2 : templates filtrés par format ---
    const showStep2 = (orientation) => {
const layoutsByFormat = {
  portrait: [
    { id: 'empty',  type: 'empty',    label: 'Page vide' },
    { id: '1x2',    rows: 1, cols: 2, label: '2 horizontales' },
    { id: '2x1',    rows: 2, cols: 1, label: '2 verticales' },
    { id: 'strip3', type: 'strip3',   label: '3 cases strip' },
    { id: '2x2',    rows: 2, cols: 2, label: '4 cases' },
    { id: '3x2',    rows: 3, cols: 2, label: '6 cases' },
    { id: '4x2big', rows: 4, cols: 2, bigBandGutter: true, label: '8 cases (bandes)' }
  ],
  paysage: [
    { id: 'empty',  type: 'empty',    label: 'Page vide' },
    { id: '1x2',    rows: 1, cols: 2, label: '2 horizontales' },
    { id: '2x1',    rows: 2, cols: 1, label: '2 verticales' },
    { id: '2x2',    rows: 2, cols: 2, label: '4 cases' },
    { id: '2x3',    rows: 2, cols: 3, label: '6 cases' }
  ]
};

      const layouts = layoutsByFormat[orientation] || layoutsByFormat.portrait;

const itemsHtml = layouts.map(L => {
  const preview = L.type === 'strip3'
    ? this._buildLayoutPreviewSvg(0, 0, 'strip3')
    : L.type === 'empty'
      ? this._buildEmptyPagePreviewSvg()
      : this._buildLayoutPreviewSvg(L.rows, L.cols, null);
        return `
          <button class="planche-layouts-item" data-layout="${L.id}" data-rows="${L.rows || 0}" data-cols="${L.cols || 0}" data-bigband="${L.bigBandGutter ? '1' : '0'}" style="
            background:#fff;border:1px solid #dcdce0;border-radius:8px;padding:10px;
            cursor:pointer;text-align:center;
            display:flex;flex-direction:column;gap:6px;
            transition:border-color 0.15s, box-shadow 0.15s;
          ">
            <div style="height:120px;padding:8px;box-sizing:border-box;">${preview}</div>
            <span style="font-size:12px;color:#1e1e2e;">${L.label}</span>
          </button>
        `;
      }).join('');

      modal.innerHTML = `
        <div style="display:flex;align-items:center;justify-content:space-between;padding:14px 18px;border-bottom:1px solid #ececef;">
          <div style="display:flex;align-items:center;gap:10px;">
            <button class="planche-layouts-back" style="padding:4px 10px;background:#f0f0f3;color:#1e1e2e;border:1px solid #dcdce0;border-radius:6px;cursor:pointer;font-size:12px;">← Format</button>
            <h3 style="font-size:16px;color:#1e1e2e;margin:0;">Choisir une mise en page (${orientation})</h3>
          </div>
          <button class="planche-layouts-close" style="width:28px;height:28px;background:#f0f0f3;color:#1e1e2e;border:1px solid #dcdce0;border-radius:6px;cursor:pointer;font-size:14px;">✕</button>
        </div>
        <div style="flex:1;overflow-y:auto;padding:18px;display:grid;grid-template-columns:repeat(3,1fr);gap:12px;">
          ${itemsHtml}
        </div>

      `;

      modal.querySelector('.planche-layouts-close').addEventListener('click', close);
      modal.querySelector('.planche-layouts-back').addEventListener('click', showStep1);

    // (Le bouton "Page vide" est maintenant intégré à la grille des modèles.)

      modal.querySelectorAll('.planche-layouts-item').forEach(item => {
        item.addEventListener('mouseenter', () => {
          item.style.borderColor = '#3b82f6';
          item.style.boxShadow = '0 2px 8px rgba(59,130,246,0.2)';
        });
        item.addEventListener('mouseleave', () => {
          item.style.borderColor = '#dcdce0';
          item.style.boxShadow = 'none';
        });
        item.addEventListener('click', () => {
  const id = item.dataset.layout;
  const rows = +item.dataset.rows;
  const cols = +item.dataset.cols;
  const bigBand = item.dataset.bigband === '1';
  close();
  if (id === 'empty') {
    this._applyEmptyPage(orientation);
  } else if (id === 'strip3') {
    this._applyStrip3(orientation);
  } else {
    this._applyGaufrier(rows, cols, orientation, bigBand);
  }
});
      });
    };

    showStep1();
  },

  // ----------------------------------------------------------
  // Applique un gaufrier rows × cols sur la page courante.
  // Les cases sont créées dans la zone utile (page - marges),
  // avec une gouttière de 0.5 cm. Les cases sont verrouillées.
  // ----------------------------------------------------------
  _applyGaufrier(rows, cols, orientation, bigBandGutter) {
    this._applyingLayout = true;
    try {
    const page = this.store.getCurrentPage();
    if (!page) return;

    const validCases = (page.cases || []).filter(c => c && c.w > 0 && c.h > 0);
    if (validCases.length > 0) {
      if (!confirm('Cette page contient déjà des cases. Elles seront remplacées par le modèle choisi. Continuer ?')) {
        return;
      }
    }

    // 1. Appliquer le format (portrait/paysage) AVANT de calculer
    this._applyPageFormat(orientation || 'portrait');

    // 2. Relire la page (elle vient d'être modifiée)
    const fresh = this.store.getCurrentPage();
    if (!fresh) return;
    const { width: pageW, height: pageH } = this.store.getPagePx();
    const mLeft   = this.store.cmToPx(fresh.margins.left);
    const mRight  = this.store.cmToPx(fresh.margins.right);
    const mTop    = this.store.cmToPx(fresh.margins.top);
    const mBottom = this.store.cmToPx(fresh.margins.bottom);

    const gutter = this.store.cmToPx(0.5);
    const bigGutter = bigBandGutter ? this.store.cmToPx(1.5) : gutter;

    const zoneX = mLeft;
    const zoneY = mTop;
    const zoneW = pageW - mLeft - mRight;
    const zoneH = pageH - mTop - mBottom;

    // Gouttière verticale (entre colonnes) = 0.5 cm toujours.
    // Gouttière horizontale (entre rangées/bandes) = 0.5 cm ou 1.5 cm
    // selon bigBandGutter (utilisé pour le template 8 cases).
    const vGutter = gutter;
    const hGutter = bigGutter;

    const caseW = (zoneW - (cols - 1) * vGutter) / cols;
    const caseH = (zoneH - (rows - 1) * hGutter) / rows;

    const newCases = [];
    const totalCases = rows * cols;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const x = zoneX + c * (caseW + vGutter);
        const y = zoneY + r * (caseH + hGutter);
        newCases.push({
          id: crypto.randomUUID(),
          x: Math.round(x),
          y: Math.round(y),
          w: Math.round(caseW),
          h: Math.round(caseH),
          // Ordre d'empilement INVERSÉ : la 1ère case créée (haut-gauche)
          // reçoit le zIndex le PLUS ÉLEVÉ → elle apparaît en n°1 dans
          // la pile de gauche (et sur son badge). Les suivantes
          // (haut-droite, puis ligne du dessous, etc.) décroissent.
          zIndex: totalCases - newCases.length,
          shape: { type: 'rect', smoothness: 0 },
          stroke: { ...DEFAULT_STROKE },
          layers: [],
          thumbnail: null,
          modified: true,
          locked: true
        });
      }
    }
    this.selectedCaseId = null;
    this.selectedPageTextId = null;
    this.sculptMode = false;

    this.store.update(() => {
      const p = this.store.getCurrentPage();
      if (!p) return;
      p.cases = newCases;
    });

    this.selectCase(null);
    } finally {
      setTimeout(() => { this._applyingLayout = false; }, 0);
    }
  },

  // ----------------------------------------------------------
  // Drag d'une ligne horizontale à l'indice r (entre rangée r et r+1).
  // ----------------------------------------------------------
  _startLineDragH(e, rIdx) {
    const st = this._marginAdjState;
    if (!st) return;
    const grid = st.grid;
    const rows = st.rows;
    const cols = st.cols;
    if (rIdx < 0 || rIdx >= rows - 1) return;

    const start = this.eventToPageCoords(e);
    const Y0 = (st.rowBottom[rIdx] + st.rowTop[rIdx + 1]) / 2;
    const gutter = st.rowTop[rIdx + 1] - st.rowBottom[rIdx];

    const minY = st.rowTop[rIdx] + 20;
    const maxY = st.rowBottom[rIdx + 1] - 20 - gutter;

    const onMove = (ev) => {
      const { y } = this.eventToPageCoords(ev);
      let Y = Math.round(Y0 + (y - start.y));
      Y = Math.max(minY, Math.min(maxY, Y));

      const newHTop = Math.max(20, Y - st.rowTop[rIdx]);
      for (let c = 0; c < cols; c++) {
        grid[rIdx][c].h = Math.round(newHTop);
      }
      const newYBot = Y + gutter;
      const newHBot = Math.max(20, st.rowBottom[rIdx + 1] - newYBot);
      for (let c = 0; c < cols; c++) {
        grid[rIdx + 1][c].y = Math.round(newYBot);
        grid[rIdx + 1][c].h = Math.round(newHBot);
      }

      if (this._marginAdjLayer) {
        this._marginAdjLayer.querySelectorAll(`[data-line-index="${rIdx}"][data-line-type="h"]`).forEach(el => {
          if (el.tagName === 'line') {
            el.setAttribute('y1', Y);
            el.setAttribute('y2', Y);
          } else {
            el.setAttribute('cy', Y);
          }
        });
      }
      this.render(this.store.getState());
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
  // Applique un layout "3 cases strip" (1 grande en haut, 2 en bas).
  // Toutes les cases sont verrouillées.
  // ----------------------------------------------------------
  _applyStrip3(orientation) {
    if (orientation === 'paysage') return;

    this._applyingLayout = true;
    try {
    const page = this.store.getCurrentPage();
    if (!page) return;

    const validCases = (page.cases || []).filter(c => c && c.w > 0 && c.h > 0);
    if (validCases.length > 0) {
      if (!confirm('Cette page contient déjà des cases. Elles seront remplacées par le modèle choisi. Continuer ?')) {
        return;
      }
    }

    // 1. Appliquer le format portrait AVANT de calculer
    this._applyPageFormat('portrait');

    // 2. Relire la page
    const fresh = this.store.getCurrentPage();
    if (!fresh) return;
    const { width: pageW, height: pageH } = this.store.getPagePx();
    const mLeft   = this.store.cmToPx(fresh.margins.left);
    const mRight  = this.store.cmToPx(fresh.margins.right);
    const mTop    = this.store.cmToPx(fresh.margins.top);
    const mBottom = this.store.cmToPx(fresh.margins.bottom);

    const gutter = this.store.cmToPx(0.5);

    const zoneX = mLeft;
    const zoneY = mTop;
    const zoneW = pageW - mLeft - mRight;
    const zoneH = pageH - mTop - mBottom;

    // 60 % pour la case du haut, 40 % pour les deux du bas.
    const topH = (zoneH - gutter) * 0.6;
    const botH = zoneH - topH - gutter;
    const botW = (zoneW - gutter) / 2;

    const newCases = [];

    newCases.push({
      id: crypto.randomUUID(),
      x: Math.round(zoneX),
      y: Math.round(zoneY),
      w: Math.round(zoneW),
      h: Math.round(topH),
      // Grande case du haut = n°1 de la pile → zIndex le plus élevé
      zIndex: 3,
      shape: { type: 'rect', smoothness: 0 },
      stroke: { ...DEFAULT_STROKE },
      layers: [],
      thumbnail: null,
      modified: true,
      locked: true
    });

    newCases.push({
      id: crypto.randomUUID(),
      x: Math.round(zoneX),
      y: Math.round(zoneY + topH + gutter),
      w: Math.round(botW),
      h: Math.round(botH),
      // Case bas-gauche = n°2
      zIndex: 2,
      shape: { type: 'rect', smoothness: 0 },
      stroke: { ...DEFAULT_STROKE },
      layers: [],
      thumbnail: null,
      modified: true,
      locked: true
    });

    newCases.push({
      id: crypto.randomUUID(),
      x: Math.round(zoneX + botW + gutter),
      y: Math.round(zoneY + topH + gutter),
      w: Math.round(botW),
      h: Math.round(botH),
      // Case bas-droite = n°3 → zIndex le plus petit
      zIndex: 1,
      shape: { type: 'rect', smoothness: 0 },
      stroke: { ...DEFAULT_STROKE },
      layers: [],
      thumbnail: null,
      modified: true,
      locked: true
    });

    this.selectedCaseId = null;
    this.selectedPageTextId = null;
    this.sculptMode = false;

    this.store.update(() => {
      const p = this.store.getCurrentPage();
      if (!p) return;
      p.cases = newCases;
    });

    this.selectCase(null);
    } finally {
      setTimeout(() => { this._applyingLayout = false; }, 0);
    }
  },

  // ----------------------------------------------------------
  // Ouvre une modal pour choisir une image de la Bibliothèque
  // et créer une case à ses dimensions.
  // ----------------------------------------------------------
  _openImageImportModal(options = {}) {
    const { forceNewCase = false, forceTargetCaseId = undefined } = options;
    
    // Si on ouvre un import depuis Planche, on n'est plus dans
    // un contexte Comp : on efface toute cible Comp en attente.
    window.__pendingCompImageTargetCaseId = null;

    document.querySelectorAll('.planche-image-modal-backdrop').forEach(el => el.remove());

    const state = this.store.getState();
    const assets = state.assets || [];

    // Détermine la case cible :
    // - forceNewCase : ignore la sélection, crée une nouvelle case
    //   (utilisé par le bouton "Importer une image" de la colonne gauche)
    // - forceTargetCaseId : insère dans cette case spécifique
    //   (utilisé par le bouton "Importer une image" sur les cases)
    // - sinon : utilise la case sélectionnée (comportement historique
    //   du bouton 🖼 du topbar)
    let targetCaseId;
    if (forceNewCase) {
      targetCaseId = null;
    } else if (forceTargetCaseId !== undefined) {
      targetCaseId = forceTargetCaseId;
    } else {
      targetCaseId = this.selectedCaseId;
    }

    // Si l'Album est vide : on bascule vers l'onglet Album.
    // On mémorise la case cible pour que, si l'utilisateur clique
    // ensuite sur "Planche" depuis l'Album, l'image s'insère DANS
    // cette case au lieu de créer une nouvelle case.
    if (!assets.length) {
      this._pendingImageTargetCaseId = targetCaseId || null;
      const libTabBtn = document.querySelector('.tab-btn[data-space="bibliotheque"]');
      if (libTabBtn) libTabBtn.click();
      return;
    }

    const backdrop = document.createElement('div');
    backdrop.className = 'planche-image-modal-backdrop';

    // Groupe par boîtes (même logique que Retouche et Comp)
    const boxes = state.boxes || [];
    const autoBox = boxes.find(b => b.type === 'auto');
    const customBoxes = boxes.filter(b => b.type === 'custom');
    const pending = assets.filter(a => !a.boxId);

    const renderBoxCategory = (boxName, items) => `
      <div class="planche-image-modal-category">
        <h4>${boxName} (${items.length})</h4>
        <div class="planche-image-modal-grid">
          ${items.map(a => `
            <div class="planche-image-modal-item" data-asset-id="${a.id}" title="${a.name}">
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
      <div class="planche-image-modal">
        <div class="planche-image-modal-header">
          <h3>Importer une image comme case</h3>
          <button class="planche-image-modal-close">✕</button>
        </div>
        <div class="planche-image-modal-body">${body}</div>
      </div>
    `;

    // Adapte le titre de la modale selon le contexte.
    if (targetCaseId) {
      const h = backdrop.querySelector('.planche-image-modal-header h3');
      if (h) h.textContent = 'Insérer une image dans la case sélectionnée';
    }

    const close = () => {
      backdrop.remove();
      if (this._imageModalEscHandler) {
        window.removeEventListener('keydown', this._imageModalEscHandler);
        this._imageModalEscHandler = null;
      }
    };

    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) close();
    });
    backdrop.querySelector('.planche-image-modal-close').addEventListener('click', close);

    this._imageModalEscHandler = (e) => {
      if (e.key === 'Escape') close();
    };
    window.addEventListener('keydown', this._imageModalEscHandler);

    // Clic sur une image → insertion dans la case sélectionnée OU
    // création d'une nouvelle case, selon le contexte.
    backdrop.querySelectorAll('.planche-image-modal-item').forEach(item => {
      item.addEventListener('click', () => {
        const assetId = item.dataset.assetId;
        close();
        if (targetCaseId) {
          this._insertImageInSelectedCase(assetId, targetCaseId);
        } else {
          this._createCaseFromImage(assetId);
        }
      });
    });

    document.body.appendChild(backdrop);
  },
  // ----------------------------------------------------------
  // Insère une image dans la case ciblée, en mode "cover" centré.
  // - L'image est agrandie pour couvrir toute la case (le plus
  //   petit côté de l'image touche le plus petit côté de la case)
  // - Elle est centrée
  // - Le débordement est masqué par le clip de la case
  // - Si plusieurs images existaient déjà dans la case, elles sont
  //   retirées (une seule image par case).
  // ----------------------------------------------------------
  _insertImageInSelectedCase(assetId, caseId) {
    const asset = this.store.getAsset(assetId);
    if (!asset) return;
    const c = this.store.getCase(caseId);
    if (!c) return;

    const img = new Image();
    img.onload = () => {
      const naturalW = img.naturalWidth || 200;
      const naturalH = img.naturalHeight || 200;
      const ratioImg = naturalW / naturalH;
      const ratioCase = c.w / c.h;

      // Calcul "cover" : on remplit la case, quitte à déborder.
      let w, h, x, y;
      if (ratioImg > ratioCase) {
        // Image plus large que la case : hauteur = case, largeur déborde
        h = c.h;
        w = Math.round(c.h * ratioImg);
        x = Math.round((c.w - w) / 2);
        y = 0;
      } else {
        // Image plus haute (ou égale) : largeur = case, hauteur déborde
        w = c.w;
        h = Math.round(c.w / ratioImg);
        x = 0;
        y = Math.round((c.h - h) / 2);
      }

      // Trouver ou créer un calque dans la case (un seul type de
      // calque désormais : on prend le premier, sinon on en crée un).
      if (!c.layers) c.layers = [];
      let imgLayer = c.layers[0];
      if (!imgLayer) {
        imgLayer = {
          id: crypto.randomUUID(),
          name: 'Calque 1',
          order: 0,
          type: 'drawing',
          visible: true,
          locked: false,
          opacity: 1.0,
          objects: []
        };
        c.layers.push(imgLayer);
      }

      // Retirer toutes les images existantes du calque (remplacement)
      imgLayer.objects = (imgLayer.objects || []).filter(o => o.type !== 'image');

      // Ajouter la nouvelle image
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
      imgLayer.objects.push(obj);

      this.store.update(() => {
        c.modified = true;
      });
      this.render(this.store.getState());
      this.selectCase(c.id);
    };
    img.onerror = () => {
      this.showToast('Impossible de charger l\'image.');
    };
    img.src = asset.currentSrc;
  },

  // ----------------------------------------------------------
  // Crée une case aux dimensions exactes d'une image
  // et insère l'image dans le calque image de la case.
  // ----------------------------------------------------------
   _createCaseFromImage(assetId) {
    return new Promise((resolve) => {
      const asset = this.store.getAsset(assetId);
      if (!asset) { resolve(null); return; }
      const page = this.store.getCurrentPage();
      if (!page) { resolve(null); return; }

      const img = new Image();
      img.onload = () => {
        const { width: pageW, height: pageH } = this.store.getPagePx();
        const naturalW = img.naturalWidth || 200;
        const naturalH = img.naturalHeight || 200;

        let w = naturalW;
        let h = naturalH;
        const maxW = Math.round(pageW * 0.8);
        const maxH = Math.round(pageH * 0.8);
        const ratio = naturalW / naturalH;
        if (w > maxW) { w = maxW; h = Math.round(w / ratio); }
        if (h > maxH) { h = maxH; w = Math.round(h * ratio); }

        const cascade = (this.store.getCurrentPage()?.cases.length || 0) % 5;
        const offset = cascade * 20;
        const x = Math.round((pageW - w) / 2) + offset;
        const y = Math.round((pageH - h) / 2) + offset;

        const layer1 = {
          id: crypto.randomUUID(),
          name: 'Calque 1',
          order: 0,
          type: 'drawing',
          visible: true,
          locked: false,
          opacity: 1.0,
          objects: []
        };

        const imageObj = {
          id: crypto.randomUUID(),
          type: 'image',
          assetId: assetId,
          x: 0, y: 0,
          w: Math.round(w),
          h: Math.round(h),
          rotation: 0,
          opacity: 1.0,
          inlineSrc: null,
          crop: null,
          filters: {}
        };
        layer1.objects.push(imageObj);

        const c = {
          id: crypto.randomUUID(),
          x: Math.round(x), y: Math.round(y),
          w: Math.round(w), h: Math.round(h),
          zIndex: (this.store.getCurrentPage()?.cases.length || 0) + 1,
          shape: { type: 'rect', smoothness: 0 },
          stroke: { ...DEFAULT_STROKE },
          layers: [ layer1 ],
          thumbnail: null, modified: true
        };

        this.store.update(() => {
          const p = this.store.getCurrentPage();
          if (p) p.cases.push(c);
        });
        this.selectCase(c.id);
        resolve(c.id);
      };
      img.onerror = () => {
        const { width: pageW, height: pageH } = this.store.getPagePx();
        const w = 300, h = 300;
        const x = Math.round((pageW - w) / 2);
        const y = Math.round((pageH - h) / 2);
        const layer1 = {
          id: crypto.randomUUID(),
          name: 'Calque 1', order: 0, type: 'drawing',
          visible: true, locked: false, opacity: 1.0, objects: []
        };
        const c = {
          id: crypto.randomUUID(),
          x, y, w, h,
          zIndex: (this.store.getCurrentPage()?.cases.length || 0) + 1,
          shape: { type: 'rect', smoothness: 0 },
          stroke: { ...DEFAULT_STROKE },
          layers: [ layer1 ],
          thumbnail: null, modified: true
        };
        this.store.update(() => {
          const p = this.store.getCurrentPage();
          if (p) p.cases.push(c);
        });
        this.selectCase(c.id);
        resolve(c.id);
      };
      img.src = asset.currentSrc;
    });
  },
  // ----------------------------------------------------------
  // Gestion clic/drag sur une case
  // ----------------------------------------------------------
    onCaseMouseDown(e, caseId) {
    // En mode multi-select :
    //   - clic simple sur case déjà sélectionnée → garder seule (Q2c)
    //   - clic sur case non-sélectionnée → l'ajouter au Set
    //   - drag → ajouter au Set + déplacer tout le groupe
    if (this._multiSelectMode) {
      e.stopPropagation();
      const wasSelected = this._multiSelection.has(caseId);

      const startClientX = e.clientX;
      const startClientY = e.clientY;
      let dragging = false;

      const onMove = (ev) => {
        const dist = Math.hypot(ev.clientX - startClientX, ev.clientY - startClientY);
        if (!dragging && dist > this.dragThreshold) {
          dragging = true;
          if (!this._multiSelection.has(caseId)) {
            this._multiSelection.add(caseId);
            this.refreshSelectionUI();
          }
          this._startDragMultiSelection(ev);
        }
      };

      const onUp = () => {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
        if (dragging) return;
        if (wasSelected) {
          this._multiSelection.clear();
          this._multiSelection.add(caseId);
        } else {
          this._multiSelection.add(caseId);
        }
        this.refreshSelectionUI();
        this.renderProps();
        this.render(this.store.getState());
      };

      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
      return;
    }

    // Maj+Clic = ouvrir la case dans Comp
    if (e.shiftKey) {
      e.stopPropagation();
      this.selectCase(caseId);
      this.eventBus.emit('comp:open-request', { caseId });
      return;
    }

    const cc = this.store.getCase(caseId);

    if (this.sculptMode && this.selectedCaseId === caseId) {
      e.stopPropagation();
      this.sculptMode = false;
      this.refreshSelectionUI();
      return;
    }

    const wasAlreadySelected = (this.selectedCaseId === caseId);

    // Case verrouillée : on autorise la sélection mais pas le drag
    // ni l'entrée en mode sculpture.
    // - 1er clic (case non sélectionnée) : sélection silencieuse
    // - 2e clic (case déjà sélectionnée) : message au centre pour
    //   expliquer pourquoi la case ne bouge pas
    if (cc && cc.locked) {
      e.stopPropagation();
      if (!wasAlreadySelected) {
        this.selectCase(caseId);
      } else {
        this._showLockedMessage();
      }
      return;
    }

    if (!wasAlreadySelected) {
      e.stopPropagation();
      this.selectCase(caseId);
    }

    // Empêche le comportement natif du navigateur : sélection de
    // texte, drag-and-drop HTML5 d'une image SVG, curseur "main"
    // par défaut. Sans ce preventDefault, un clic-glissé sur une
    // case peut déclencher un drag natif (fantôme qui suit le
    // pointeur) qui masque notre propre handler mousemove et
    // empêche le déplacement de la case.
    e.preventDefault();

    const startCoords = this.eventToPageCoords(e);
    const startClientX = e.clientX;
    const startClientY = e.clientY;
    let dragging = false;

    const onMove = (ev) => {
      const dist = Math.hypot(ev.clientX - startClientX, ev.clientY - startClientY);
      if (!dragging && dist > this.dragThreshold) {
        dragging = true;
        this.startDragCase(ev, caseId, startCoords);
      }
    };

    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      // Clic simple (sans drag) sur une case DÉJÀ sélectionnée →
      // bascule le mode "étirement sans contenu" (poignées pleines).
      if (!dragging && wasAlreadySelected) {
        this._contentResizeMode = !this._contentResizeMode;
        this.refreshSelectionUI();
        this.renderProps();
        this.render(this.store.getState());
      }
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  },
  // ----------------------------------------------------------
  // Déplacement groupé : toutes les cases du Set _multiSelection
  // (sauf verrouillées) suivent le curseur du même delta.
  // ----------------------------------------------------------
  _startDragMultiSelection(e) {
    const page = this.store.getCurrentPage();
    if (!page) return;

    const start = this.eventToPageCoords(e);

    // Snapshot des positions de départ (uniquement les non-verrouillées)
    const initialPositions = new Map();
    for (const cid of this._multiSelection) {
      const c = page.cases.find(cc => cc.id === cid);
      if (!c) continue;
      if (c.locked) continue;
      initialPositions.set(cid, { x: c.x, y: c.y });
    }

    if (initialPositions.size === 0) return;

    const onMove = (ev) => {
      const cur = this.eventToPageCoords(ev);
      const dx = cur.x - start.x;
      const dy = cur.y - start.y;

      for (const [cid, orig] of initialPositions) {
        const c = page.cases.find(cc => cc.id === cid);
        if (!c) continue;
        c.x = Math.round(orig.x + dx);
        c.y = Math.round(orig.y + dy);
        const g = this.svgLayer.querySelector(`.planche-case-g[data-case-id="${cid}"]`);
        if (g) g.setAttribute('transform', `translate(${c.x} ${c.y})`);
      }
      this.renderProps();
    };

    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      this.store.update(() => {});
      this.render(this.store.getState());
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  },

  // ----------------------------------------------------------
  // AIMANTATION (snapping)
  // ----------------------------------------------------------
  // Calcule une position corrigée pour une case en cours de drag,
  // en fonction des autres cases de la page et des marges de page.
  //
  // - proposed : la position que la souris voudrait donner
  //              (objet { x, y })
  // - caseEnCours : la case qu'on déplace (elle-même, pas une copie)
  // - autresCases : tableau des AUTRES cases de la page
  // - seuil : tolérance en px PAGE (pas en px écran)
  //
  // Renvoie :
  //   { x, y, guides }
  //   - x, y : position corrigée (aimantée si un alignement a été trouvé)
  //   - guides : tableau de traits à dessiner
  //              { type: 'v'|'h', pos: coordonnée }
  //              'v' = trait vertical (x = pos)
  //              'h' = trait horizontal (y = pos)
  // ----------------------------------------------------------
 // ----------------------------------------------------------
// Calcule l'aimantation d'un REDIMENSIONNEMENT de case.
// Ne s'occupe que des poignées de côté (n, s, e, w).
// Reçoit le rectangle proposé et renvoie le rectangle corrigé
// + les traits d'aide à dessiner.
// ----------------------------------------------------------
_computeSnapResizeEdge(rect, handle, autresCases, seuil) {
  let { x, y, w, h } = rect;
  const guides = [];
  const page = this.store.getCurrentPage();

  // 1. Construire les cibles X et Y (mêmes règles que _computeSnap)
  const targetsX = [];
  const targetsY = [];

  for (const other of autresCases) {
    targetsX.push(other.x, other.x + other.w, other.x + other.w / 2);
    targetsY.push(other.y, other.y + other.h, other.y + other.h / 2);
  }

if (page) {
  const mLeft   = this.store.cmToPx(page.margins.left);
  const mRight  = this.store.cmToPx(page.margins.right);
  const mTop    = this.store.cmToPx(page.margins.top);
  const mBottom = this.store.cmToPx(page.margins.bottom);
  const pageW   = this.store.getPagePx().width;
  const pageH   = this.store.getPagePx().height;
  targetsX.push(mLeft, pageW - mRight);
  targetsY.push(mTop, pageH - mBottom);

  // Guides verticaux et horizontaux
  if (page.guides) {
    for (const gx of page.guides.vertical) targetsX.push(gx);
    for (const gy of page.guides.horizontal) targetsY.push(gy);
  }
}

  // 2. Aimantation horizontale
  //    - handles contenant 'w' : n, w → bord gauche
  //    - handles contenant 'e' : n, e → bord droit
  //    includes() permet aux coins ('nw', 'sw', 'ne', 'se') de
  //    matcher aussi, alors que l'égalité stricte les excluait.
  const hasLeft  = handle.includes('w');
  const hasRight = handle.includes('e');

  if (hasLeft) {
    const edge = x;
    let best = null;
    for (const t of targetsX) {
      const d = Math.abs(edge - t);
      if (d < seuil && (!best || d < best.d)) best = { d, t };
    }
    if (best) {
      const newW = w + (x - best.t);
      if (newW >= 20) {
        x = best.t;
        w = newW;
        guides.push({ type: 'v', pos: best.t });
      }
    }
  } else if (hasRight) {
    const edge = x + w;
    let best = null;
    for (const t of targetsX) {
      const d = Math.abs(edge - t);
      if (d < seuil && (!best || d < best.d)) best = { d, t };
    }
    if (best) {
      const newW = best.t - x;
      if (newW >= 20) {
        w = newW;
        guides.push({ type: 'v', pos: best.t });
      }
    }
  }

  // 3. Aimantation verticale
  //    - handles contenant 'n' : bord haut
  //    - handles contenant 's' : bord bas
  const hasTop    = handle.includes('n');
  const hasBottom = handle.includes('s');

  if (hasTop) {
    const edge = y;
    let best = null;
    for (const t of targetsY) {
      const d = Math.abs(edge - t);
      if (d < seuil && (!best || d < best.d)) best = { d, t };
    }
    if (best) {
      const newH = h + (y - best.t);
      if (newH >= 20) {
        y = best.t;
        h = newH;
        guides.push({ type: 'h', pos: best.t });
      }
    }
  } else if (hasBottom) {
    const edge = y + h;
    let best = null;
    for (const t of targetsY) {
      const d = Math.abs(edge - t);
      if (d < seuil && (!best || d < best.d)) best = { d, t };
    }
    if (best) {
      const newH = best.t - y;
      if (newH >= 20) {
        h = newH;
        guides.push({ type: 'h', pos: best.t });
      }
    }
  }

  return { x, y, w, h, guides };
},
  _computeSnap(proposed, caseEnCours, autresCases, seuil) {
    // 1. Si rien à aligner (aucune autre case), on retourne tel quel
    //    + on tente quand même l'alignement sur les marges de page.
    const page = this.store.getCurrentPage();
    const guides = [];

    // Position naturelle (sans snap)
    let bestX = proposed.x;
    let bestY = proposed.y;
    let bestDx = Infinity;
    let bestDy = Infinity;

    // Liste des "lignes" à considérer :
    // - Pour les cas cibles : chaque bord (gauche, droit, haut, bas)
    //   + le centre vertical (cx) + le centre horizontal (cy).
    // - Pour les marges de page : 4 lignes (les marges intérieures).

    // Construire les cibles X (colonnes) et Y (rangées)
    const targetsX = [];   // { pos, label }
    const targetsY = [];   // { pos, label }

    // a) Bords et centres des autres cases
    for (const other of autresCases) {
      const ox = other.x;
      const oy = other.y;
      const or = other.x + other.w;
      const ob = other.y + other.h;
      const ocx = other.x + other.w / 2;
      const ocy = other.y + other.h / 2;

      targetsX.push(ox, or, ocx);
      targetsY.push(oy, ob, ocy);
    }

    // b) Marges de page (marges intérieures)
    if (page) {
      const mLeft   = this.store.cmToPx(page.margins.left);
      const mRight  = this.store.cmToPx(page.margins.right);
      const mTop    = this.store.cmToPx(page.margins.top);
      const mBottom = this.store.cmToPx(page.margins.bottom);
      const pageW   = this.store.getPagePx().width;
      const pageH   = this.store.getPagePx().height;

      targetsX.push(mLeft, pageW - mRight);
      targetsY.push(mTop, pageH - mBottom);
    }

    // c) GUIDES verticaux et horizontaux
    if (page && page.guides) {
      for (const gx of page.guides.vertical) targetsX.push(gx);
      for (const gy of page.guides.horizontal) targetsY.push(gy);
    }

    // 2. Les 3 "ancres" de la case déplacée : gauche, droite, centre (X) ;
    //    haut, bas, centre (Y).
    //    Pour chaque ancre, on cherche la cible la plus proche dans la
    //    direction correspondante.
    const anchorsX = [
      { offset: 0,               kind: 'gauche' },
      { offset: caseEnCours.w,   kind: 'droite' },
      { offset: caseEnCours.w/2, kind: 'centre' }
    ];
    const anchorsY = [
      { offset: 0,               kind: 'haut' },
      { offset: caseEnCours.h,   kind: 'bas' },
      { offset: caseEnCours.h/2, kind: 'centre' }
    ];

    // Pour X : on trouve le meilleur rapprochement
    for (const a of anchorsX) {
      const anchorPos = proposed.x + a.offset;
      for (const t of targetsX) {
        const d = Math.abs(anchorPos - t);
        if (d < seuil && d < bestDx) {
          bestDx = d;
          // Le déplacement à appliquer : t - anchorPos
          bestX = proposed.x + (t - anchorPos);
        }
      }
    }

    // Pour Y : même chose
    for (const a of anchorsY) {
      const anchorPos = proposed.y + a.offset;
      for (const t of targetsY) {
        const d = Math.abs(anchorPos - t);
        if (d < seuil && d < bestDy) {
          bestDy = d;
          bestY = proposed.y + (t - anchorPos);
        }
      }
    }

    // 3. Construire les traits à afficher
    //    Un trait vertical par alignement X trouvé (à la position cible)
    //    Un trait horizontal par alignement Y trouvé
    if (bestDx !== Infinity) {
      // Retrouve la cible exacte qui a gagné (pour le trait)
      // On re-parcourt (rapide, peu d'éléments)
      for (const a of anchorsX) {
        const anchorPos = proposed.x + a.offset;
        for (const t of targetsX) {
          if (Math.abs(anchorPos - t) === bestDx) {
            guides.push({ type: 'v', pos: t });
            break;
          }
        }
        if (guides.some(g => g.type === 'v')) break;
      }
    }
    if (bestDy !== Infinity) {
      for (const a of anchorsY) {
        const anchorPos = proposed.y + a.offset;
        for (const t of targetsY) {
          if (Math.abs(anchorPos - t) === bestDy) {
            guides.push({ type: 'h', pos: t });
            break;
          }
        }
        if (guides.some(g => g.type === 'h')) break;
      }
    }

       return { x: bestX, y: bestY, guides };
  },


  // ----------------------------------------------------------
  // Calcule l'aimantation d'un REDIMENSIONNEMENT de coin
  // (nw, ne, sw, se) en préservant le ratio d'origine.
  //
  // Principe :
  //  - on identifie les deux bords manipulés (ex : 'nw' → gauche + haut),
  //  - on cherche la meilleure cible pour chacun des deux axes,
  //  - on snappe UNIQUEMENT l'axe dont la cible est la plus proche,
  //  - on recalcule l'autre dimension à partir du ratio orig.w/orig.h,
  //  - le coin opposé à la poignée reste ancré (bord droit pour 'w',
  //    bord gauche pour 'e', bord bas pour 'n', bord haut pour 's').
  //
  // Retourne { x, y, w, h, guides } — guides contient 0 ou 1 trait
  // (un seul axe est snappé).
  // ----------------------------------------------------------
  _computeSnapResizeCorner(rect, handle, orig, autresCases, seuil) {
    let { x, y, w, h } = rect;
    const guides = [];
    const page = this.store.getCurrentPage();

    // Construire les cibles X et Y (mêmes règles que les autres snaps)
    const targetsX = [];
    const targetsY = [];
    for (const other of autresCases) {
      targetsX.push(other.x, other.x + other.w, other.x + other.w / 2);
      targetsY.push(other.y, other.y + other.h, other.y + other.h / 2);
    }
    if (page) {
      const mLeft   = this.store.cmToPx(page.margins.left);
      const mRight  = this.store.cmToPx(page.margins.right);
      const mTop    = this.store.cmToPx(page.margins.top);
      const mBottom = this.store.cmToPx(page.margins.bottom);
      const pageW   = this.store.getPagePx().width;
      const pageH   = this.store.getPagePx().height;
      targetsX.push(mLeft, pageW - mRight);
      targetsY.push(mTop, pageH - mBottom);
      if (page.guides) {
        for (const gx of page.guides.vertical) targetsX.push(gx);
        for (const gy of page.guides.horizontal) targetsY.push(gy);
      }
    }

    // Bords manipulés selon la poignée
    const hasLeft   = handle.includes('w');
    const hasRight  = handle.includes('e');
    const hasTop    = handle.includes('n');
    const hasBottom = handle.includes('s');

    const edgeX = hasLeft ? x : (x + w);
    const edgeY = hasTop  ? y : (y + h);

    // Chercher la meilleure cible sur chaque axe
    let bestX = null;
    if (hasLeft || hasRight) {
      for (const t of targetsX) {
        const d = Math.abs(edgeX - t);
        if (d < seuil && (!bestX || d < bestX.d)) bestX = { d, t };
      }
    }
    let bestY = null;
    if (hasTop || hasBottom) {
      for (const t of targetsY) {
        const d = Math.abs(edgeY - t);
        if (d < seuil && (!bestY || d < bestY.d)) bestY = { d, t };
      }
    }

    // Ratio d'origine (largeur / hauteur)
    const ratio = orig.w / orig.h;

    // Ancres : coin opposé à la poignée (reste fixe)
    const anchorRight  = orig.x + orig.w;   // bord droit fixe si hasLeft
    const anchorBottom = orig.y + orig.h;   // bord bas fixe si hasTop

    // Choisir l'axe à snapper (le plus proche). En cas d'égalité, X.
    let snapAxis = null;
    if (bestX && bestY) {
      snapAxis = bestX.d <= bestY.d ? 'x' : 'y';
    } else if (bestX) {
      snapAxis = 'x';
    } else if (bestY) {
      snapAxis = 'y';
    }

    if (snapAxis === 'x' && bestX) {
      let newX, newW;
      if (hasLeft) {
        newX = bestX.t;
        newW = anchorRight - newX;
      } else {
        newX = orig.x;
        newW = bestX.t - orig.x;
      }
      if (newW < 20) return { x, y, w, h, guides: [] };
      const newH = newW / ratio;
      if (newH < 20) return { x, y, w, h, guides: [] };
      const newY = hasTop ? (anchorBottom - newH) : orig.y;
      x = newX; y = newY; w = newW; h = newH;
      guides.push({ type: 'v', pos: bestX.t });
    } else if (snapAxis === 'y' && bestY) {
      let newY, newH;
      if (hasTop) {
        newY = bestY.t;
        newH = anchorBottom - newY;
      } else {
        newY = orig.y;
        newH = bestY.t - orig.y;
      }
      if (newH < 20) return { x, y, w, h, guides: [] };
      const newW = newH * ratio;
      if (newW < 20) return { x, y, w, h, guides: [] };
      const newX = hasLeft ? (anchorRight - newW) : orig.x;
      x = newX; y = newY; w = newW; h = newH;
      guides.push({ type: 'h', pos: bestY.t });
    }

    return { x, y, w, h, guides };
  },

  // ----------------------------------------------------------
  // DESSIN DES TRAITS D'AIMANTATION
  // ----------------------------------------------------------
  // Dessine les traits d'aide (verticals / horizontaux) sur le
  // calque SVG de la planche, en fonction des guides calculés
  // par _computeSnap.
  // ----------------------------------------------------------
  _drawSnapGuides(guides) {
    // 1. Efface les anciens traits (on redessine à chaque appel)
    this._clearSnapGuides();

    // 2. Si aucun guide, on ne fait rien
    if (!guides || guides.length === 0) return;

    // 3. Récupère les dimensions de la page pour dimensionner les traits
    const { width: pageW, height: pageH } = this.store.getPagePx();

    // 4. Crée un groupe SVG qui va contenir tous les traits
    //    (on le stocke dans this._snapGuidesLayer pour pouvoir
    //    le supprimer facilement au prochain appel)
    const NS = 'http://www.w3.org/2000/svg';
    const layer = document.createElementNS(NS, 'g');
    layer.setAttribute('class', 'planche-snap-guides');
    layer.style.pointerEvents = 'none';   // ne capte aucun clic

    // 5. Pour chaque guide, créer une <line> SVG
    for (const g of guides) {
      const line = document.createElementNS(NS, 'line');
      if (g.type === 'v') {
        // Trait vertical : de (pos, 0) à (pos, pageH)
        line.setAttribute('x1', g.pos);
        line.setAttribute('y1', 0);
        line.setAttribute('x2', g.pos);
        line.setAttribute('y2', pageH);
      } else if (g.type === 'h') {
        // Trait horizontal : de (0, pos) à (pageW, pos)
        line.setAttribute('x1', 0);
        line.setAttribute('y1', g.pos);
        line.setAttribute('x2', pageW);
        line.setAttribute('y2', g.pos);
      } else {
        continue;   // type inconnu, on ignore
      }
      line.setAttribute('stroke', '#dc2626');       // rouge signal, plus vif
      line.setAttribute('stroke-width', '2.5');     // plus épais
      line.setAttribute('stroke-dasharray', '8 4'); // pointillés plus longs
      line.setAttribute('vector-effect', 'non-scaling-stroke');
      // Halo blanc : deux attributs pour maximiser la lisibilité sur fond chargé
      line.style.filter = 'drop-shadow(0 0 1.5px #ffffff) drop-shadow(0 0 1.5px #ffffff)';
      layer.appendChild(line);
    }

    // 6. Ajoute le groupe au calque SVG de la planche
    this.svgLayer.appendChild(layer);
    this._snapGuidesLayer = layer;
  },

  // ----------------------------------------------------------
  // Efface tous les traits d'aide actuellement affichés
  // ----------------------------------------------------------
  _clearSnapGuides() {
    if (this._snapGuidesLayer) {
      this._snapGuidesLayer.remove();
      this._snapGuidesLayer = null;
    }
  },

  // ----------------------------------------------------------
  // Déplace la sélection courante (case ou texte libre) de (dx, dy)
  // en pixels PAGE. Utilisé par les flèches du clavier.
  //
  // - dx, dy peuvent être négatifs
  // - Les valeurs sont arrondies (pour éviter les demi-pixels)
  // - Si la case est sélectionnée : on déplace la case entière
  // - Si un texte est sélectionné : on déplace le texte
  // ----------------------------------------------------------
  _moveSelectionBy(dx, dy) {
    // --- Cas 1 : case sélectionnée ---
    if (this.selectedCaseId) {
      const c = this.store.getCase(this.selectedCaseId);
      if (!c) return;
      if (c.locked) return;

      c.x = Math.round(c.x + dx);
      c.y = Math.round(c.y + dy);

      // Met à jour le SVG immédiatement (sans re-render complet)
      const g = this.svgLayer.querySelector(`.planche-case-g[data-case-id="${c.id}"]`);
      if (g) g.setAttribute('transform', `translate(${c.x} ${c.y})`);

      // Rafraîchit les poignées (elles sont positionnées en absolu)
      this.refreshSelectionUI();
      this.renderProps();

      // Marque l'état comme modifié (pour la sauvegarde)
      this.store.update(() => {});
      return;
    }

    // --- Cas 2 : texte libre sélectionné ---
    if (this.selectedPageTextId) {
      const page = this.store.getCurrentPage();
      if (!page) return;
      const t = (page.texts || []).find(x => x.id === this.selectedPageTextId);
      if (!t) return;
      if (t.locked) return;

      t.x = Math.round(t.x + dx);
      t.y = Math.round(t.y + dy);

      // Met à jour le <g> du texte
      const g = this.svgLayer.querySelector(`.planche-page-text[data-page-text-id="${t.id}"]`);
      if (g) {
        g.setAttribute('transform',
          `translate(${t.x} ${t.y}) translate(${t.w / 2} ${t.h / 2}) rotate(${t.rotation || 0}) translate(${-t.w / 2} ${-t.h / 2})`);
      }

      // Rafraîchit le cadre de sélection du texte
      this.refreshSelectionUI();
      this.renderProps();
      this.store.update(() => {});
    }
  },


  // ----------------------------------------------------------
  // Déplacement (drag)
  // ----------------------------------------------------------
  startDragCase(e, caseId, startCoords) {
    const c = this.store.getCase(caseId);
    if (!c) return;

    const start = startCoords || this.eventToPageCoords(e);
    const origX = c.x, origY = c.y;

    // --- Prépare la liste des autres cases (une seule fois au début) ---
    // On la fige pour la durée du drag : si l'utilisateur ajoute une case
    // pendant qu'il drag, tant pis, on n'inclut pas la nouvelle.
    const page = this.store.getCurrentPage();
    const autresCases = page
      ? (page.cases || []).filter(cc => cc.id !== caseId && !cc.hidden)
      : [];

    // Seuil d'aimantation : 8 px À L'ÉCRAN, donc divisé par le zoom
    // pour que ce soit 8 px visuels quel que soit le niveau de zoom.
    const seuil = 8 / this.zoom;

    // Dernière position effective (aimantée ou non) — utilisée au mouseup
    let finalX = origX;
    let finalY = origY;

    const onMove = (ev) => {
      const { x, y } = this.eventToPageCoords(ev);

      // Position naturelle (celle que la souris voudrait donner)
      const proposed = {
        x: origX + (x - start.x),
        y: origY + (y - start.y)
      };

      // Calcule la position aimantée + les traits à dessiner
      const snap = this._computeSnap(proposed, c, autresCases, seuil);

      // Applique la position corrigée
      c.x = Math.round(snap.x);
      c.y = Math.round(snap.y);
      finalX = c.x;
      finalY = c.y;

      // Déplace visuellement la case
      const g = this.svgLayer.querySelector(`.planche-case-g[data-case-id="${caseId}"]`);
      if (g) g.setAttribute('transform', `translate(${c.x} ${c.y})`);

      // Dessine / efface les traits
      this._drawSnapGuides(snap.guides);

      // Rafraîchit l'UI (poignées, panneau)
      this.refreshSelectionUI();
      this.renderProps();
    };

    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);

      // Efface les traits
      this._clearSnapGuides();

      // Fige la position finale
      c.x = finalX;
      c.y = finalY;

      this.store.update(() => {});
      this.render(this.store.getState());
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  },
  // ----------------------------------------------------------
  // Mode sculpture
  // ----------------------------------------------------------
  enterSculptMode() {
    if (!this.selectedCaseId) return;
    const c = this.store.getCase(this.selectedCaseId);
    if (!c) return;
    if (c.locked) return;

    // Convertit immédiatement la forme en polygone (rectangle → 4 coins,
    // ellipse → 16 points sur l'ovale) pour que la section "Forme"
    // (bouton "Revenir à…", slider Douceur) apparaisse tout de suite.
    this.ensurePolygon(c);

    this.sculptMode = true;
    this.refreshSelectionUI();
    this.renderProps();
    this.render(this.store.getState());

    if (!this._sculptHintShown) {
      this._sculptHintShown = true;
      this.showToast("Mode sculpture : déplacez les points, cliquez sur un bord pour en ajouter, clic droit pour en supprimer. Re-cliquez sur la forme pour revenir aux poignées.");
    }
  },

  showToast(message, duration = 5000) {
    const old = document.querySelector('.planche-toast');
    if (old) old.remove();

    const t = document.createElement('div');
    t.className = 'planche-toast';
    t.textContent = message;
    document.body.appendChild(t);

    setTimeout(() => {
      t.classList.add('fade-out');
      setTimeout(() => t.remove(), 400);
    }, duration);
  },
  
  // ----------------------------------------------------------
  // Bascule le mode "prévisualisation en place" : cache les cadres,
  // badges, marges grises et guides, et assombrit le fond autour
  // de la page. Re-clic pour revenir à l'édition.
  // ----------------------------------------------------------
  _togglePreviewInPlace() {
    this._previewInPlace = !this._previewInPlace;
    const root = this.container.querySelector('.planche-root');
    if (root) root.classList.toggle('preview-in-place', this._previewInPlace);

    const btn = this.container.querySelector('button[data-tool="preview-inplace"]');
    if (btn) btn.classList.toggle('active', this._previewInPlace);
  },  
  
  // ----------------------------------------------------------
  // Affiche un message au CENTRE de l'écran pour expliquer qu'une
  // case verrouillée ne peut pas être déplacée / transformée.
  // ----------------------------------------------------------
  _showLockedMessage() {
    const old = document.querySelector('.planche-locked-toast');
    if (old) old.remove();

    const t = document.createElement('div');
    t.className = 'planche-locked-toast';
    t.textContent = '🔒 Ouvrez le cadenas pour déplacer ou transformer la case';
    document.body.appendChild(t);

    setTimeout(() => {
      t.classList.add('fade-out');
      setTimeout(() => t.remove(), 400);
    }, 2200);
  },

  // ----------------------------------------------------------
  // Redimensionnement (poignées)
  // ----------------------------------------------------------
  startResize(e, pos) {
    if (this.sculptMode) return;
    const caseId = this.selectedCaseId;
    const c = this.store.getCase(caseId);
    if (!c) return;
    if (c.locked) return;

    const start = this.eventToPageCoords(e);
    const orig = { x: c.x, y: c.y, w: c.w, h: c.h };
    // Prépare la liste des autres cases et le seuil d'aimantation.
// (une seule fois, pas à chaque mouvement de souris)
const pageForSnap = this.store.getCurrentPage();
const autresCases = pageForSnap
  ? (pageForSnap.cases || []).filter(cc => cc.id !== caseId && !cc.hidden)
  : [];
const seuilSnap = 8 / this.zoom;

    const isPolygon = c.shape?.type === 'polygon' && c.shape.points?.length >= 3;
    const origPoints = isPolygon
      ? c.shape.points.map(p => ({ x: p.x, y: p.y }))
      : null;

    const contentSnapshot = this._snapshotContent(c);
        // Si Ctrl (ou Cmd sur Mac) est enfoncé au moment de saisir la poignée,
    // on redimensionne la case SANS mettre à l'échelle son contenu :
    // les objets gardent leur taille et leur position d'origine, seule la
    // fenêtre de la case change.
     // Mode "sans scaling" : activé par Ctrl/Cmd maintenu OU par le
    // mode étirement (2e clic sur la case déjà sélectionnée).
    const noScaleContent = this._contentResizeMode || e.ctrlKey || e.metaKey;

    const isCorner = pos === 'nw' || pos === 'ne' || pos === 'sw' || pos === 'se';

    const onMove = (ev) => {
      const { x, y } = this.eventToPageCoords(ev);
      const dx = x - start.x, dy = y - start.y;
      let { x: nx, y: ny, w: nw, h: nh } = orig;

      if (isCorner) {
        // Poignées de coin : redimensionnement proportionnel (ratio préservé).
        // On calcule deux échelles candidates (une par axe), puis on retient
        // celle qui s'écarte le plus de 1 (= axe dominant du geste).
        const scaleW = pos.includes('e')
          ? (orig.w + dx) / orig.w
          : (orig.w - dx) / orig.w;
        const scaleH = pos.includes('s')
          ? (orig.h + dy) / orig.h
          : (orig.h - dy) / orig.h;
        const scale = Math.abs(scaleW - 1) > Math.abs(scaleH - 1) ? scaleW : scaleH;
        const minScale = Math.max(20 / orig.w, 20 / orig.h);
        const s = Math.max(minScale, scale);

        nw = orig.w * s;
        nh = orig.h * s;

        // Recalage : le coin opposé reste fixe, le coin manipulé suit.
        if (pos.includes('w')) nx = orig.x + orig.w - nw;
        if (pos.includes('n')) ny = orig.y + orig.h - nh;

        // Aimantation sur UN SEUL axe (pour préserver le ratio).
        // On snappe le bord manipulé le plus proche d'une cible, puis
        // on recalcule l'autre dimension à partir du ratio d'origine.
        // Le coin opposé à la poignée reste ancré (cf. _computeSnapResizeCorner).
        const snapped = this._computeSnapResizeCorner(
          { x: nx, y: ny, w: nw, h: nh },
          pos,
          orig,
          autresCases,
          seuilSnap
        );
        nx = snapped.x;
        ny = snapped.y;
        nw = snapped.w;
        nh = snapped.h;

        if (snapped.guides.length > 0) {
          this._drawSnapGuides(snapped.guides);
        } else {
          this._clearSnapGuides();
        }
      } else {
        // Poignées de bord : redimensionnement libre (un seul axe).
        if (pos.includes('e')) nw = Math.max(20, orig.w + dx);
        if (pos.includes('w')) { nw = Math.max(20, orig.w - dx); nx = orig.x + (orig.w - nw); }
        if (pos.includes('s')) nh = Math.max(20, orig.h + dy);
        if (pos.includes('n')) { nh = Math.max(20, orig.h - dy); ny = orig.y + (orig.h - nh); }

        // Aimantation pour les poignées de côté (comportement inchangé).
        const snapped = this._computeSnapResizeEdge(
          { x: nx, y: ny, w: nw, h: nh },
          pos,
          autresCases,
          seuilSnap
        );
        nx = snapped.x;
        ny = snapped.y;
        nw = snapped.w;
        nh = snapped.h;

        if (snapped.guides.length > 0) {
          this._drawSnapGuides(snapped.guides);
        } else {
          this._clearSnapGuides();
        }
      }

      Object.assign(c, {
        x: Math.round(nx), y: Math.round(ny),
        w: Math.round(nw), h: Math.round(nh)
      });

      if (isPolygon && !noScaleContent) {
        const scaleX = orig.w > 0 ? (nw / orig.w) : 1;
        const scaleY = orig.h > 0 ? (nh / orig.h) : 1;
        c.shape.points = origPoints.map(p => ({
          x: Math.round(p.x * scaleX),
          y: Math.round(p.y * scaleY)
        }));
      }

      const scaleX = orig.w > 0 ? (nw / orig.w) : 1;
      const scaleY = orig.h > 0 ? (nh / orig.h) : 1;

      if (!noScaleContent) {
        // Mode normal : tout le contenu est mis à l'échelle.
        this._scaleContent(c, contentSnapshot, scaleX, scaleY);
      } else {
        // Mode "étirement sans contenu" : on restaure les objets à
        // leur état de départ, puis on les translate du décalage du
        // coin haut-gauche de la case. Résultat : chaque objet reste
        // EXACTEMENT à sa position visuelle sur la page, et seule la
        // fenêtre de la case s'étend autour.
        this._restoreContentFromSnapshot(c, contentSnapshot);

        // Décalage du coin haut-gauche : si on étend vers W (gauche),
        // nx diminue → offsetX > 0 → on pousse les objets vers la droite
        // dans leur repère local (donc visuellement inchangés).
        const offsetX = orig.x - Math.round(nx);
        const offsetY = orig.y - Math.round(ny);
        if (offsetX !== 0 || offsetY !== 0) {
          this._translateContent(c, offsetX, offsetY);
        }
      }

      this.updateCasePath(c);
      this.refreshSelectionUI();
      this.renderProps();
      this.render(this.store.getState());
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      this._clearSnapGuides();
      this.store.update(() => {});
      // Plus de snap automatique sur resize : le cadrage de l'image
      // est défini dans Comp et doit être respecté. Pour coller une
      // case à son image, utiliser le bouton "Ajuster la case à
      // l'image" dans le panneau Propriétés de Comp.
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  },
   // ----------------------------------------------------------
  // Détecte si la case contient exactement un objet image et
  // rien d'autre. Retourne l'objet image, ou null.
  // ----------------------------------------------------------
  _findImageOnlyObject(c) {
    let imgCount = 0, otherCount = 0, theImage = null;
    for (const layer of c.layers || []) {
      for (const obj of layer.objects || []) {
        if (obj.type === 'image') { imgCount++; theImage = obj; }
        else { otherCount++; }
      }
    }
    if (imgCount !== 1 || otherCount !== 0) return null;
    return theImage;
  },

  // ----------------------------------------------------------
  // Calcule la zone VISIBLE d'une image dans sa boîte,
  // en tenant compte de preserveAspectRatio="xMidYMid meet".
  // Retourne { x, y, w, h } dans le repère local de la case
  // (où l'image est positionnée à img.x, img.y avec w×h).
  // ----------------------------------------------------------
  _getImageVisibleZone(img, naturalW, naturalH) {
    const imgRatio = naturalW / naturalH;
    const boxRatio = img.w / img.h;
    let visW, visH, visX, visY;
    if (imgRatio > boxRatio) {
      // Image plus large que la boîte → limitée par la largeur
      visW = img.w;
      visH = img.w / imgRatio;
      visX = img.x;
      visY = img.y + (img.h - visH) / 2;
    } else if (imgRatio < boxRatio) {
      // Image plus haute que la boîte → limitée par la hauteur
      visH = img.h;
      visW = img.h * imgRatio;
      visX = img.x + (img.w - visW) / 2;
      visY = img.y;
    } else {
      // Ratios identiques : l'image remplit la boîte
      visW = img.w;
      visH = img.h;
      visX = img.x;
      visY = img.y;
    }
    return { x: visX, y: visY, w: visW, h: visH };
  },


  _snapshotContent(c) {
    const snap = { layers: [] };
    for (const layer of c.layers || []) {
      const lSnap = { id: layer.id, objects: [] };
      for (const obj of layer.objects || []) {
        if (obj.type === 'image') {
          lSnap.objects.push({
            id: obj.id, type: 'image',
            x: obj.x, y: obj.y, w: obj.w, h: obj.h
          });
        } else if (obj.type === 'stroke') {
          lSnap.objects.push({
            id: obj.id, type: 'stroke',
            points: obj.points.map(p => ({ x: p.x, y: p.y })),
            width: obj.width || 3
          });
        } else if (obj.type === 'shape') {
          lSnap.objects.push({
            id: obj.id, type: 'shape',
            x1: obj.x1, y1: obj.y1,
            x2: obj.x2, y2: obj.y2,
            width: obj.width || 3,
            radius: obj.radius || 0,
            sculptPoints: obj.sculpt?.points
              ? obj.sculpt.points.map(p => ({ x: p.x, y: p.y }))
              : null
          });
         } else if (obj.type === 'bubble') {
          lSnap.objects.push({
            id: obj.id, type: 'bubble',
            x: obj.x, y: obj.y, w: obj.w, h: obj.h,
            tail: obj.tail ? {
              x: obj.tail.x,
              y: obj.tail.y,
              q1Offset: obj.tail.q1Offset,
              q2Offset: obj.tail.q2Offset
            } : null,
            lineWidth: obj.lineWidth ?? 2,
            radius: obj.radius || 0,
            fontSize: obj.textStyle?.fontSize ?? 16,
            sculptPoints: obj.sculpt?.points
              ? obj.sculpt.points.map(p => ({ x: p.x, y: p.y }))
              : null
          });
        } else if (obj.type === 'emanata') {
          // Émanata : on capture x/y/w/h. On ne capture PAS
          // lineWidth ni rotation ni couleurs : lineWidth a un
          // vector-effect="non-scaling-stroke" dans le rendu
          // (donc insensible à l'échelle), rotation reste un angle
          // (inchangé), et les couleurs ne sont pas scalables.
          lSnap.objects.push({
            id: obj.id, type: 'emanata',
            x: obj.x, y: obj.y, w: obj.w, h: obj.h
          });
        }
      }
      snap.layers.push(lSnap);
    }
    return snap;
  },

  _scaleContent(c, snap, scaleX, scaleY) {
    const avgScale = (scaleX + scaleY) / 2;
    for (const lSnap of snap.layers) {
      const layer = (c.layers || []).find(l => l.id === lSnap.id);
      if (!layer) continue;
      for (const oSnap of lSnap.objects) {
        const obj = (layer.objects || []).find(o => o.id === oSnap.id);
        if (!obj) continue;

        if (obj.type === 'image') {
          obj.x = Math.round(oSnap.x * scaleX);
          obj.y = Math.round(oSnap.y * scaleY);
          obj.w = Math.max(1, Math.round(oSnap.w * scaleX));
          obj.h = Math.max(1, Math.round(oSnap.h * scaleY));
        } else if (obj.type === 'bubble') {
          // Position et taille
          obj.x = Math.round(oSnap.x * scaleX);
          obj.y = Math.round(oSnap.y * scaleY);
          obj.w = Math.max(1, Math.round(oSnap.w * scaleX));
          obj.h = Math.max(1, Math.round(oSnap.h * scaleY));

          // Queue : on scale la position RELATIVE de la queue par rapport
          // au coin haut-gauche de la bulle, puis on replace en absolu.
          // Sinon la queue reste à sa position absolue d'origine et la
          // bulle se déforme autour.
          if (obj.tail && oSnap.tail) {
            const relX = oSnap.tail.x - oSnap.x;
            const relY = oSnap.tail.y - oSnap.y;
            obj.tail.x = Math.round(obj.x + relX * scaleX);
            obj.tail.y = Math.round(obj.y + relY * scaleY);
          }

          // Épaisseur du trait : mise à l'échelle (moyenne des deux axes)
          if (oSnap.lineWidth != null) {
            obj.lineWidth = Math.max(0.5, oSnap.lineWidth * avgScale);
          }

          // Arrondi (bulle rect)
          if (oSnap.radius) {
            obj.radius = Math.max(0, oSnap.radius * avgScale);
          }

          // Taille de police du texte de la bulle
          if (obj.textStyle && oSnap.fontSize != null) {
            obj.textStyle.fontSize = Math.max(6, Math.round(oSnap.fontSize * avgScale));
          }

          // Points sculptés (bulle sculptée)
          if (oSnap.sculptPoints && obj.sculpt?.points) {
            obj.sculpt.points = oSnap.sculptPoints.map(p => ({
              x: Math.round(p.x * scaleX),
              y: Math.round(p.y * scaleY)
            }));
          }
        } else if (obj.type === 'stroke') {
          obj.points = oSnap.points.map(p => ({
            x: Math.round(p.x * scaleX),
            y: Math.round(p.y * scaleY)
          }));
          obj.width = Math.max(0.5, oSnap.width * avgScale);
        } else if (obj.type === 'shape') {
          // Bounding box
          obj.x1 = Math.round(oSnap.x1 * scaleX);
          obj.y1 = Math.round(oSnap.y1 * scaleY);
          obj.x2 = Math.round(oSnap.x2 * scaleX);
          obj.y2 = Math.round(oSnap.y2 * scaleY);

          // Épaisseur du trait et arrondi
          obj.width = Math.max(0.5, oSnap.width * avgScale);
          if (oSnap.radius) {
            obj.radius = Math.max(0, oSnap.radius * avgScale);
          }

          // Points de sculpture éventuels
          if (oSnap.sculptPoints && obj.sculpt?.points) {
            obj.sculpt.points = oSnap.sculptPoints.map(p => ({
              x: Math.round(p.x * scaleX),
              y: Math.round(p.y * scaleY)
            }));
          }
        } else if (obj.type === 'emanata') {
          // Émanata : on met à l'échelle la position et la taille.
          // Le trait (lineWidth) n'est pas scalé volontairement :
          // dans le rendu il a vector-effect="non-scaling-stroke",
          // ce qui le fige à 2 pixels écran quel que soit le zoom
          // ou la taille de l'émanata. Cohérent avec le fait que
          // le trait ne grossit pas visuellement quand la case
          // s'agrandit dans les autres rendus.
          obj.x = Math.round(oSnap.x * scaleX);
          obj.y = Math.round(oSnap.y * scaleY);
          obj.w = Math.max(1, Math.round(oSnap.w * scaleX));
          obj.h = Math.max(1, Math.round(oSnap.h * scaleY));
        }
      }
    }
  },

  // ----------------------------------------------------------
  // Restaure les objets au snapshot (utilisé avant un translate en
  // mode étirement sans contenu, pour repartir de la position d'origine
  // sans accumuler les offsets à chaque frame).
  // ----------------------------------------------------------
  _restoreContentFromSnapshot(c, snap) {
    for (const lSnap of snap.layers) {
      const layer = (c.layers || []).find(l => l.id === lSnap.id);
      if (!layer) continue;
      for (const oSnap of lSnap.objects) {
        const obj = (layer.objects || []).find(o => o.id === oSnap.id);
        if (!obj) continue;

        if (obj.type === 'image' || obj.type === 'bubble' || obj.type === 'text') {
          obj.x = oSnap.x;
          obj.y = oSnap.y;
          obj.w = oSnap.w;
          obj.h = oSnap.h;
          if (obj.type === 'bubble') {
            if (oSnap.tail) {
              obj.tail = {
                ...(obj.tail || {}),
                x: oSnap.tail.x,
                y: oSnap.tail.y,
                q1Offset: oSnap.tail.q1Offset,
                q2Offset: oSnap.tail.q2Offset
              };
            }
            if (oSnap.lineWidth != null) obj.lineWidth = oSnap.lineWidth;
            if (oSnap.radius != null) obj.radius = oSnap.radius;
            if (obj.textStyle && oSnap.fontSize != null) {
              obj.textStyle.fontSize = oSnap.fontSize;
            }
            if (oSnap.sculptPoints && obj.sculpt?.points) {
              obj.sculpt.points = oSnap.sculptPoints.map(p => ({ x: p.x, y: p.y }));
            }
          }
        } else if (obj.type === 'stroke') {
          obj.points = oSnap.points.map(p => ({ x: p.x, y: p.y }));
          if (oSnap.width != null) obj.width = oSnap.width;
        } else if (obj.type === 'shape') {
          obj.x1 = oSnap.x1;
          obj.y1 = oSnap.y1;
          obj.x2 = oSnap.x2;
          obj.y2 = oSnap.y2;
          if (oSnap.width != null) obj.width = oSnap.width;
          if (oSnap.radius != null) obj.radius = oSnap.radius;
          if (oSnap.sculptPoints && obj.sculpt?.points) {
            obj.sculpt.points = oSnap.sculptPoints.map(p => ({ x: p.x, y: p.y }));
          }
        }
      }
    }
  },

  // ----------------------------------------------------------
  // Décale tous les objets de la case de (dx, dy) dans leur repère
  // local. Utilisé en mode étirement sans contenu : les objets
  // suivent ainsi le déplacement du coin haut-gauche de la case,
  // donc restent ancrés à leur position ABSOLUE sur la page.
  // ----------------------------------------------------------
  _translateContent(c, dx, dy) {
    for (const layer of c.layers || []) {
      for (const obj of layer.objects || []) {
        if (obj.type === 'image' || obj.type === 'bubble' || obj.type === 'text') {
          obj.x = Math.round(obj.x + dx);
          obj.y = Math.round(obj.y + dy);
          if (obj.type === 'bubble' && obj.tail) {
            obj.tail.x = Math.round(obj.tail.x + dx);
            obj.tail.y = Math.round(obj.tail.y + dy);
          }
        } else if (obj.type === 'stroke') {
          obj.points = obj.points.map(p => ({
            x: Math.round(p.x + dx),
            y: Math.round(p.y + dy)
          }));
        } else if (obj.type === 'shape') {
          obj.x1 = Math.round(obj.x1 + dx);
          obj.y1 = Math.round(obj.y1 + dy);
          obj.x2 = Math.round(obj.x2 + dx);
          obj.y2 = Math.round(obj.y2 + dy);
        }
      }
    }
  },

  // ----------------------------------------------------------
  // Drag du point d'arrondi
  // ----------------------------------------------------------
  
  

  // ----------------------------------------------------------
  // Drag du point d'arrondi
  // ----------------------------------------------------------
  startRadiusDrag(e) {
    const caseId = this.selectedCaseId;
    const c = this.store.getCase(caseId);
    if (!c) return;

    const start = this.eventToPageCoords(e);
    const startRadius = c.stroke?.radius || 0;
    const maxRadius = Math.min(c.w, c.h) / 2;

    const onMove = (ev) => {
      const { y } = this.eventToPageCoords(ev);
      const dy = y - start.y;
      const newRadius = Math.max(0, Math.min(maxRadius, startRadius + dy));
      if (!c.stroke) c.stroke = {};
      c.stroke.radius = Math.round(newRadius);

      this.updateCasePath(c);
      this.refreshSelectionUI();
      this.renderProps();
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
  // Polygone
  // ----------------------------------------------------------
  getCasePolygonPoints(c) {
    if (c.shape?.type === 'polygon' && c.shape.points?.length >= 3) {
      return c.shape.points.map(p => ({ x: c.x + p.x, y: c.y + p.y }));
    }
    return [
      { x: c.x,           y: c.y },
      { x: c.x + c.w,     y: c.y },
      { x: c.x + c.w,     y: c.y + c.h },
      { x: c.x,           y: c.y + c.h }
    ];
  },

  ensurePolygon(c) {
    if (c.shape?.type === 'polygon' && c.shape.points?.length >= 3) return;

    // Mémorise la forme d'origine pour pouvoir la restaurer plus tard
    // via le bouton "Revenir à ..." dans les Propriétés.
    if (c.shape?.type === 'ellipse') {
      c._originalShape = 'ellipse';
    } else {
      c._originalShape = 'rect';
    }

    if (c.shape?.type === 'ellipse') {
      // Point de départ pour sculpter un ovale : 16 points répartis
      // régulièrement sur l'ellipse, en coordonnées locales (0..w, 0..h).
      const cx = c.w / 2;
      const cy = c.h / 2;
      const rx = c.w / 2;
      const ry = c.h / 2;
      const N = 16;
      const points = [];
      for (let i = 0; i < N; i++) {
        const a = (i / N) * Math.PI * 2 - Math.PI / 2;
        points.push({
          x: Math.round(cx + Math.cos(a) * rx),
          y: Math.round(cy + Math.sin(a) * ry)
        });
      }
      c.shape = { type: 'polygon', points, smoothness: c.shape?.smoothness || 50 };
      return;
    }

    // Rectangle (cas par défaut) : 4 coins
    c.shape = {
      type: 'polygon',
      points: [
        { x: 0,     y: 0 },
        { x: c.w,   y: 0 },
        { x: c.w,   y: c.h },
        { x: 0,     y: c.h }
      ],
      smoothness: c.shape?.smoothness || 0
    };
  },
  // ----------------------------------------------------------
  // Drag d'une poignée d'arc (ouverture/fermeture d'un ovale)
  // which = 'end' ou 'start'
  // ----------------------------------------------------------
  startArcHandleDrag(e, which = 'end') {
    const c = this.store.getCase(this.selectedCaseId);
    if (!c || c.shape?.type !== 'ellipse') return;

    const cx = c.x + c.w / 2;
    const cy = c.y + c.h / 2;
    const rx = c.w / 2;
    const ry = c.h / 2;
    if (rx === 0 || ry === 0) return;

    let startAngle = c.arc?.startAngle ?? 0;
    let endAngle = c.arc?.endAngle ?? 90;

    if (!c.arc && which === 'end') {
      this.store.update(() => {
        c.arc = { startAngle: 0, endAngle: 90 };
      });
      startAngle = 0;
      endAngle = 90;
    }

    const onMove = (ev) => {
      const { x, y } = this.eventToPageCoords(ev);
      let angle = (Math.atan2(y - cy, x - cx) * 180) / Math.PI;
      if (angle < 0) angle += 360;
      if (ev.shiftKey) angle = Math.round(angle / 15) * 15;

      if (which === 'end') {
        endAngle = angle;
        let delta = endAngle - startAngle;
        while (delta < 0) delta += 360;
        c.arc = (delta < 5 || delta > 355)
          ? null
          : { startAngle, endAngle, closeSector: c.arc?.closeSector };
      } else {
        startAngle = angle;
        let delta = endAngle - startAngle;
        while (delta < 0) delta += 360;
        c.arc = (delta < 5 || delta > 355)
          ? null
          : { startAngle, endAngle, closeSector: c.arc?.closeSector };
      }

      this.updateCasePath(c);
      this.refreshSelectionUI();
    };

    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      this.store.update(() => {});
      this.render(this.store.getState());
      this.renderProps();
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  },

  startVertexDrag(e, index) {
    const c = this.store.getCase(this.selectedCaseId);
    if (!c) return;

    this.hideAddPointCursor();
    this.ensurePolygon(c);

    const start = this.eventToPageCoords(e);
    const origPt = { ...c.shape.points[index] };

    const onMove = (ev) => {
      const { x, y } = this.eventToPageCoords(ev);
      const dx = x - start.x;
      const dy = y - start.y;
      c.shape.points[index].x = Math.round(origPt.x + dx);
      c.shape.points[index].y = Math.round(origPt.y + dy);
      this.updateCasePath(c);
      this.refreshSelectionUI();
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      this.normalizePolygon(c);
      this.store.update(() => {});
      this.updateCasePath(c);
      this.refreshSelectionUI();
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  },

  insertVertex(afterIndex, absX, absY) {
    const c = this.store.getCase(this.selectedCaseId);
    if (!c) return;
    this.ensurePolygon(c);

    const pts = c.shape.points;
    const a = pts[afterIndex];
    const b = pts[(afterIndex + 1) % pts.length];

    let newPt;
    if (typeof absX === 'number' && typeof absY === 'number') {
      newPt = { x: absX - c.x, y: absY - c.y };
    } else {
      newPt = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    }

    pts.splice(afterIndex + 1, 0, newPt);
    this.updateCasePath(c);
    this.refreshSelectionUI();
  },

  onSvgMouseMove(e) {
    if (!this.sculptMode) { this.hideAddPointCursor(); return; }
    const c = this.store.getCase(this.selectedCaseId);
    if (!c) { this.hideAddPointCursor(); return; }

    const { x, y } = this.eventToPageCoords(e);
    const pts = this.getCasePolygonPoints(c);
    const n = pts.length;

    let best = null;
    for (let i = 0; i < n; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % n];
      const proj = this.projectPointOnSegment({ x, y }, a, b);
      if (!best || proj.dist < best.dist) {
        best = { ...proj, segmentIndex: i };
      }
    }

    if (!best) { this.hideAddPointCursor(); return; }

    const tolerance = 12 / this.zoom;
    if (best.dist > tolerance) {
      this.hideAddPointCursor();
      return;
    }

    this.showAddPointCursor(best.x, best.y, best.segmentIndex, best.t);
  },

  projectPointOnSegment(p, a, b) {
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

  showAddPointCursor(x, y, segmentIndex, t) {
    this.hideAddPointCursor();

    const g = document.createElementNS(SVG_NS, 'g');
    g.setAttribute('class', 'planche-add-point-cursor-group');
    g.dataset.segmentIndex = segmentIndex;
    g.dataset.x = x;
    g.dataset.y = y;
    g.dataset.t = t;

    const r = 9 / this.zoom;

    const circle = document.createElementNS(SVG_NS, 'circle');
    circle.setAttribute('class', 'planche-add-point-cursor');
    circle.setAttribute('cx', x);
    circle.setAttribute('cy', y);
    circle.setAttribute('r', r);
    g.appendChild(circle);

    const plusSize = 4 / this.zoom;
    const line1 = document.createElementNS(SVG_NS, 'line');
    line1.setAttribute('class', 'planche-add-point-plus');
    line1.setAttribute('x1', x - plusSize);
    line1.setAttribute('y1', y);
    line1.setAttribute('x2', x + plusSize);
    line1.setAttribute('y2', y);
    g.appendChild(line1);

    const line2 = document.createElementNS(SVG_NS, 'line');
    line2.setAttribute('class', 'planche-add-point-plus');
    line2.setAttribute('x1', x);
    line2.setAttribute('y1', y - plusSize);
    line2.setAttribute('x2', x);
    line2.setAttribute('y2', y + plusSize);
    g.appendChild(line2);

    const verticesGroup = this.svgLayer.querySelector('.planche-vertices-group');
    if (verticesGroup) {
      this.svgLayer.insertBefore(g, verticesGroup);
    } else {
      this.svgLayer.appendChild(g);
    }
  },

  hideAddPointCursor() {
    this.svgLayer.querySelectorAll('.planche-add-point-cursor-group').forEach(el => el.remove());
  },

  removeVertex(index) {
    const c = this.store.getCase(this.selectedCaseId);
    if (!c) return;
    this.ensurePolygon(c);

    if (c.shape.points.length <= 3) return;
    c.shape.points.splice(index, 1);

    this.updateCasePath(c);
    this.refreshSelectionUI();
  },

  normalizePolygon(c) {
    if (c.shape?.type !== 'polygon') return;
    const pts = c.shape.points;
    if (!pts.length) return;

    const minX = Math.min(...pts.map(p => p.x));
    const minY = Math.min(...pts.map(p => p.y));
    const maxX = Math.max(...pts.map(p => p.x));
    const maxY = Math.max(...pts.map(p => p.y));

    pts.forEach(p => { p.x -= minX; p.y -= minY; });

    c.x += minX;
    c.y += minY;
    c.w = Math.max(1, maxX - minX);
    c.h = Math.max(1, maxY - minY);
  },

  // ----------------------------------------------------------
  // Supprime toutes les cases de la multi-sélection en une fois.
  // ----------------------------------------------------------
  _deleteMultiSelection() {
    if (this._multiSelection.size === 0) return;
    const ids = new Set(this._multiSelection);
    this.store.update(() => {
      const p = this.store.getCurrentPage();
      if (!p) return;
      p.cases = (p.cases || []).filter(c => !ids.has(c.id));
    });
    this._multiSelection.clear();
    this.refreshSelectionUI();
    this.renderProps();
    this.render(this.store.getState());
  },


  async deleteSelected() {
    if (!this.selectedCaseId) return;

    const c = this.store.getCase(this.selectedCaseId);
    if (!c) return;

    // Une case est "vide" si aucun de ses calques ne contient d'objet.
    // (Une case sans calques, ou avec des calques dont tous les
    //  objets[] sont vides, est considérée comme vide.)
    const isEmpty = !(c.layers || []).some(l => (l.objects || []).length > 0);

    // On ne demande confirmation que pour les cases NON vides,
    // et seulement si l'utilisateur n'a pas coché "ne plus me demander".
    if (!isEmpty && !this.skipDeleteConfirm) {
      const choice = await this._confirmDelete();
      if (choice.skip) this.skipDeleteConfirm = true;
      if (!choice.ok) return;
    }

    const id = this.selectedCaseId;
    this.store.update(() => {
      const p = this.store.getCurrentPage();
      if (p) p.cases = p.cases.filter(cc => cc.id !== id);
    });
    this.selectCase(null);
  },

  // ----------------------------------------------------------
  // Monte ou descend une case dans l'ordre de superposition.
  // direction = +1 : monte d'un cran (au-dessus de la suivante)
  // direction = -1 : descend d'un cran (en dessous de la précédente)
  // ----------------------------------------------------------
  _moveCaseZ(caseId, direction) {
    const page = this.store.getCurrentPage();
    if (!page) return;
    const cases = page.cases || [];
    if (cases.length < 2) return;

    // Trie les cases par zIndex croissant (= ordre bas → haut)
    const sorted = [...cases].sort((a, b) => {
      const az = (typeof a.zIndex === 'number') ? a.zIndex : 0;
      const bz = (typeof b.zIndex === 'number') ? b.zIndex : 0;
      if (az !== bz) return az - bz;
      return cases.indexOf(a) - cases.indexOf(b);
    });

    const idx = sorted.findIndex(c => c.id === caseId);
    if (idx === -1) return;

    const targetIdx = idx + direction;
    if (targetIdx < 0 || targetIdx >= sorted.length) return;

    // Swap
    const tmp = sorted[idx];
    sorted[idx] = sorted[targetIdx];
    sorted[targetIdx] = tmp;

    // Renumérote les zIndex à 1, 2, 3…
    sorted.forEach((c, i) => { c.zIndex = i + 1; });

    // Réordonne aussi le tableau page.cases pour rester cohérent
    // (utile pour la persistance et l'affichage des miniatures)
    this.store.update(() => {
      const p = this.store.getCurrentPage();
      if (!p) return;
      const orderMap = new Map(sorted.map((c, i) => [c.id, i]));
      p.cases.sort((a, b) => (orderMap.get(a.id) ?? 0) - (orderMap.get(b.id) ?? 0));
    });

    this.render(this.store.getState());
  },


  // Boîte de confirmation (Promise)
  _confirmDelete() {
    const old = document.querySelector('.planche-confirm-backdrop');
    if (old) old.remove();

    return new Promise((resolve) => {
      const backdrop = document.createElement('div');
      backdrop.className = 'planche-confirm-backdrop';
      backdrop.innerHTML = `
        <div class="planche-confirm-box">
          <p>Supprimer cette case ?</p>
          <label>
            <input type="checkbox" id="planche-confirm-skip">
            Ne plus me demander (durant cette session)
          </label>
          <div class="planche-confirm-actions">
            <button data-action="cancel">Annuler</button>
            <button data-action="confirm" class="danger">Supprimer</button>
          </div>
        </div>
      `;
      document.body.appendChild(backdrop);

      const close = (result) => {
        backdrop.remove();
        resolve(result);
      };

      backdrop.querySelector('[data-action="cancel"]').addEventListener('click', () => {
        close({ ok: false, skip: false });
      });
      backdrop.querySelector('[data-action="confirm"]').addEventListener('click', () => {
        close({
          ok: true,
          skip: backdrop.querySelector('#planche-confirm-skip').checked
        });
      });
    });
  },
  // ----------------------------------------------------------
  // Ajuste le zoom pour que la page soit entièrement visible
  // dans le viewport. Plafonné à 100 % (zoom max = 1).
  // ----------------------------------------------------------
  fitToViewport() {
    if (!this.viewport || !this.pageEl) return;
    if (!this.store.getCurrentPage()) return;

    const { width: pageW, height: pageH } = this.store.getPagePx();
    if (!pageW || !pageH) return;

    const style = getComputedStyle(this.viewport);
    const padX = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
    const padY = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);

    const availW = this.viewport.clientWidth - padX;
    const availH = this.viewport.clientHeight - padY;

    if (availW <= 0 || availH <= 0) return;

    const zoomMax = this._zoomMaxPhysique || 1;
    const zoomFit = Math.min(availW / pageW, availH / pageH, zoomMax);

    // setZoom se charge de borner et de rafraîchir l'affichage + le slider.
    this.setZoom(zoomFit);

    // Recentre le viewport sur le coin haut-gauche de la page.
    // (le contenu est plus petit que le viewport après fit, donc
    // on remet le scroll à zéro pour un affichage propre)
    this.viewport.scrollLeft = 0;
    this.viewport.scrollTop = 0;
  },

  // ----------------------------------------------------------
  // Renvoie les coordonnées CLIENT du centre de la case sélectionnée
  // (ou du texte libre), ou null si rien n'est sélectionné.
  // ----------------------------------------------------------
  _getSelectionAnchorClient() {
    if (!this.pageEl) return null;
    const pageRect = this.pageEl.getBoundingClientRect();

    // Case sélectionnée en priorité
    if (this.selectedCaseId) {
      const c = this.store.getCase(this.selectedCaseId);
      if (c) {
        return {
          x: pageRect.left + (c.x + c.w / 2) * this.zoom,
          y: pageRect.top + (c.y + c.h / 2) * this.zoom
        };
      }
    }

    // Texte libre sélectionné
    if (this.selectedPageTextId) {
      const page = this.store.getCurrentPage();
      const t = page && (page.texts || []).find(x => x.id === this.selectedPageTextId);
      if (t) {
        return {
          x: pageRect.left + (t.x + t.w / 2) * this.zoom,
          y: pageRect.top + (t.y + t.h / 2) * this.zoom
        };
      }
    }

    return null;
  },

  // ----------------------------------------------------------
  // Renvoie les coordonnées CLIENT du centre du viewport.
  // ----------------------------------------------------------
  _getViewportCenterClient() {
    if (!this.viewport) return null;
    const r = this.viewport.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  },

  // ----------------------------------------------------------
  // Applique un nouveau zoom en gardant le point (anchorClientX,
  // anchorClientY) à la même position visuelle dans le viewport.
  // ----------------------------------------------------------
  _zoomWithAnchor(newZoom, anchorClientX, anchorClientY, opts) {
    const vp = this.viewport;
    if (!vp || !this.pageEl) { this.setZoom(newZoom); return; }

    const oldZoom = this.zoom;
    const zoomMax = this._zoomMaxPhysique || 1;
    const clampedZoom = Math.min(zoomMax, Math.max(0.1, newZoom));
    if (Math.abs(clampedZoom - oldZoom) < 0.001) return;

    // Position visuelle de la page AVANT zoom
    const pageRectBefore = this.pageEl.getBoundingClientRect();
    const pageX = (anchorClientX - pageRectBefore.left) / oldZoom;
    const pageY = (anchorClientY - pageRectBefore.top) / oldZoom;

    const scrollLeftBefore = vp.scrollLeft;
    const scrollTopBefore = vp.scrollTop;

    // Applique le zoom
    this.setZoom(clampedZoom, opts);

    // Position visuelle de la page APRÈS zoom
    const pageRectAfter = this.pageEl.getBoundingClientRect();
    const deltaX = (pageRectAfter.left + pageX * this.zoom) - anchorClientX;
    const deltaY = (pageRectAfter.top + pageY * this.zoom) - anchorClientY;

    vp.scrollLeft = scrollLeftBefore + deltaX;
    vp.scrollTop = scrollTopBefore + deltaY;
  },


  // ----------------------------------------------------------
  // Zoom
  // ----------------------------------------------------------
  setZoom(z, opts) {
    const light = opts && opts.light;   // true = pas de redraw lourd (glissement du slider)
    const zoomMax = this._zoomMaxPhysique || 1;
    this.zoom = Math.min(zoomMax, Math.max(0.1, z));
    this.pageEl.style.transform = `scale(${this.zoom})`;

    const { width, height } = this.store.getPagePx();
    this._updatePageWrapSize(width, height);

    // Le label affiche le pourcentage UTILISATEUR (zoom / zoomMax)
    // 100% = zoom max physique (page tenant dans une A4 à l'écran)
    const pct = Math.round((this.zoom / zoomMax) * 100);
    const label = this.container.querySelector('.zoom-label');
    if (label) label.textContent = pct + ' %';

    const slider = this.container.querySelector('.zoom-slider');
    if (slider && typeof slider.setSliderValue === 'function') {
      slider.setSliderValue(pct);
    }

    if (!light) {
      this.render(this.store.getState());
      this.drawRulers();
    }
  },

  onWheelZoom(e) {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();

    const zoomMax = this._zoomMaxPhysique || 1;
    const oldZoom = this.zoom;
    const factor = e.deltaY < 0 ? 1.1 : 1 / 1.1;
    const newZoom = Math.min(zoomMax, Math.max(0.1, oldZoom * factor));
    if (newZoom === oldZoom) return;

    const vpRect = this.viewport.getBoundingClientRect();
    const mx = e.clientX - vpRect.left;
    const my = e.clientY - vpRect.top;

    const wrapRect = this.pageWrapEl.getBoundingClientRect();
    const pageX = (this.viewport.scrollLeft + mx - this.pageWrapEl.offsetLeft) / oldZoom;
    const pageY = (this.viewport.scrollTop  + my - this.pageWrapEl.offsetTop)  / oldZoom;

    this.zoom = newZoom;
    this.pageEl.style.transform = `scale(${newZoom})`;
    const { width, height } = this.store.getPagePx();
    this._updatePageWrapSize(width, height);

    const newScrollLeft = pageX * newZoom + this.pageWrapEl.offsetLeft - mx;
    const newScrollTop  = pageY * newZoom + this.pageWrapEl.offsetTop  - my;
    this.viewport.scrollLeft = newScrollLeft;
    this.viewport.scrollTop  = newScrollTop;

    const pct = Math.round((newZoom / zoomMax) * 100);
    const label = this.container.querySelector('.zoom-label');
    if (label) label.textContent = pct + ' %';
    const slider = this.container.querySelector('.zoom-slider');
    if (slider && typeof slider.setSliderValue === 'function') {
      slider.setSliderValue(pct);
    }

    this.render(this.store.getState());
    this.drawRulers();
  },
  // ----------------------------------------------------------
  // Slider personnalisé
  // ----------------------------------------------------------
  _attachCustomSlider(el, onChange) {
    const track = el.querySelector('.custom-slider-track');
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

    // Clic sur la piste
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
    el.setSliderValue = (v) => {
      value = Math.max(min, Math.min(max, Math.round(v)));
      el.dataset.value = value;
      updateVisual();
    };
  },
  // ----------------------------------------------------------
  // Marges
  // ----------------------------------------------------------
  updateMargins() {
    const p = this.store.getCurrentPage();
    if (!p) return;
    const left   = this.store.cmToPx(p.margins.left);
    const right  = this.store.cmToPx(p.margins.right);
    const top    = this.store.cmToPx(p.margins.top);
    const bottom = this.store.cmToPx(p.margins.bottom);
    const { width, height } = this.store.getPagePx();

    // Bande extérieure grise (de 0,0 à width,height)
    if (this.marginsOuterEl) {
      this.marginsOuterEl.style.left   = '0px';
      this.marginsOuterEl.style.top    = '0px';
      this.marginsOuterEl.style.width  = width + 'px';
      this.marginsOuterEl.style.height = height + 'px';
    }

    // Zone intérieure blanche (entre les pointillés)
    this.marginsEl.style.left   = left + 'px';
    this.marginsEl.style.top    = top + 'px';
    this.marginsEl.style.width  = (width - left - right) + 'px';
    this.marginsEl.style.height = (height - top - bottom) + 'px';
    this.marginsEl.style.borderWidth = p.marginStrokeWidth + 'px';
  },

   // ----------------------------------------------------------
  // Renvoie l'objet image si la case contient exactement une image
  // (peu importe les autres objets : bulles, textes, dessins…),
  // sinon null. Condition d'activation du bouton "Retoucher".
  // ----------------------------------------------------------
  _getCaseMonoImage(c) {
    if (!c || !c.layers) return null;
    let imageObj = null;
    let imageCount = 0;
    for (const layer of c.layers) {
      for (const o of layer.objects || []) {
        if (o.type === 'image') {
          imageCount++;
          if (imageCount === 1) imageObj = o;
          else return null;
        }
      }
    }
    return imageCount === 1 ? imageObj : null;
  },

  // ----------------------------------------------------------
  // Renvoie toutes les images de la case (peu importe le calque).
  // ----------------------------------------------------------
  _getCaseImages(c) {
    if (!c || !c.layers) return [];
    const imgs = [];
    for (const layer of c.layers) {
      for (const o of layer.objects || []) {
        if (o.type === 'image') imgs.push(o);
      }
    }
    return imgs;
  },

  // ----------------------------------------------------------
  // Ajuste la case sélectionnée pour épouser exactement la zone
  // visible de son image (supprime le letterboxing éventuel).
  // Les autres objets sont décalés pour préserver leur position
  // visuelle sur la page.
  // ----------------------------------------------------------
  _fitCaseToImage() {
    const c = this.store.getCase(this.selectedCaseId);
    if (!c) return;
    if (c.locked) return;

    const img = this._getCaseMonoImage(c);
    if (!img) return;
    if (img.rotation && Math.abs(img.rotation) > 0.001) return;

    const asset = this.store.getAsset(img.assetId);
    if (!asset || !asset.currentSrc) {
      this.showToast('Image introuvable.');
      return;
    }

    const image = new Image();
    image.onload = () => {
      const nW = image.naturalWidth || 1;
      const nH = image.naturalHeight || 1;
      const imgRatio = nW / nH;
      const boxRatio = img.w / img.h;

      // Calcul de la zone visible de l'image dans sa boîte
      let visW, visH, visX, visY;
      if (img.stretched) {
        visW = img.w; visH = img.h; visX = 0; visY = 0;
      } else if (imgRatio > boxRatio) {
        visW = img.w; visH = img.w / imgRatio;
        visX = 0; visY = (img.h - visH) / 2;
      } else if (imgRatio < boxRatio) {
        visH = img.h; visW = img.h * imgRatio;
        visX = (img.w - visW) / 2; visY = 0;
      } else {
        visW = img.w; visH = img.h; visX = 0; visY = 0;
      }

      // Si déjà ajustée (moins de 1 px d'écart), on prévient sans rien faire
      const alreadyFit =
        Math.abs(visW - c.w) < 1 &&
        Math.abs(visH - c.h) < 1 &&
        Math.abs(img.x + visX) < 1 &&
        Math.abs(img.y + visY) < 1;
      if (alreadyFit) {
        this.showToast("La case est déjà ajustée à l'image.");
        return;
      }

      // Position absolue de la nouvelle case (coin haut-gauche de la zone visible)
      const newPageX = c.x + img.x + visX;
      const newPageY = c.y + img.y + visY;

      // Décalage pour préserver la position visuelle des autres objets
      const dx = img.x + visX;
      const dy = img.y + visY;

      this.store.update(() => {
        // 1. Décaler tous les autres objets
        for (const layer of c.layers || []) {
          for (const o of layer.objects || []) {
            if (o.id === img.id) continue;

            if (o.type === 'image' || o.type === 'bubble' || o.type === 'text') {
              o.x -= dx;
              o.y -= dy;
              if (o.type === 'bubble' && o.tail) {
                o.tail.x -= dx;
                o.tail.y -= dy;
              }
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

        // 2. Repositionner l'image dans la nouvelle case
        img.x = 0;
        img.y = 0;
        img.w = Math.round(visW);
        img.h = Math.round(visH);

        // 3. Ajuster la case
        c.x = Math.round(newPageX);
        c.y = Math.round(newPageY);
        c.w = Math.round(visW);
        c.h = Math.round(visH);

        // 4. Forcer la forme rectangulaire (l'image est rectangulaire)
        c.shape = { type: 'rect', smoothness: 0 };
        delete c.arc;
        delete c._originalShape;

        c.modified = true;
      });

      this.render(this.store.getState());
      this.refreshSelectionUI();
      this.renderProps();
    };
    image.onerror = () => {
      this.showToast("Impossible de charger l'image.");
    };
    image.src = asset.currentSrc;
  },


   // ----------------------------------------------------------
  // Discrétise un polygone lissé en beaucoup de petits points,
  // pour que le rendu en "polygon" de Retouche paraisse courbe.
  // Reproduit exactement les courbes de buildSmoothPathD.
  // ----------------------------------------------------------
  _discretizeSmoothPolygon(points, smooth, pointsPerSegment = 10) {
    const n = points.length;
    if (n < 3) return points;
    const t = Math.max(0, Math.min(1, smooth / 100));

    const anchors = [];
    for (let i = 0; i < n; i++) {
      const curr = points[i];
      const prev = points[(i - 1 + n) % n];
      const next = points[(i + 1) % n];
      const midPrev = { x: (prev.x + curr.x) / 2, y: (prev.y + curr.y) / 2 };
      const midNext = { x: (curr.x + next.x) / 2, y: (curr.y + next.y) / 2 };
      anchors.push({
        x: curr.x * (1 - t) + (midPrev.x + midNext.x) / 2 * t,
        y: curr.y * (1 - t) + (midPrev.y + midNext.y) / 2 * t
      });
    }

    const out = [];
    for (let i = 0; i < n; i++) {
      const a = anchors[i];
      const b = anchors[(i + 1) % n];
      const ctrl = points[(i + 1) % n];
      for (let j = 0; j < pointsPerSegment; j++) {
        const u = j / pointsPerSegment;
        const mu = 1 - u;
        out.push({
          x: mu * mu * a.x + 2 * mu * u * ctrl.x + u * u * b.x,
          y: mu * mu * a.y + 2 * mu * u * ctrl.y + u * u * b.y
        });
      }
    }
    return out;
  },

  // ----------------------------------------------------------
  // Calcule la portion visible de l'image dans la case, en px
  // natifs de l'image. Retourne null si l'image est tournée ou
  // s'il n'y a aucun recouvrement.
  // Supporte deux formes de case : rect et polygone (sculpté),
  // avec prise en compte de la douceur (smoothness).
  // ----------------------------------------------------------
  _computeGuideForCaseImage(obj, c, nW, nH) {
    if (!obj || !c) return null;
    if (obj.rotation && Math.abs(obj.rotation) > 0.001) return null;

    const hasPolygonPoints = c.shape?.points && c.shape.points.length >= 3;
    const shapeType = c.shape?.type || 'rect';
    if (!hasPolygonPoints && shapeType !== 'rect') return null;
    
    const imgRatio = nW / nH;
    const boxRatio = obj.w / obj.h;

    let renderedW, renderedH, offsetX, offsetY;
    if (obj.stretched) {
      renderedW = obj.w;
      renderedH = obj.h;
      offsetX = 0;
      offsetY = 0;
    } else if (nW / nH > obj.w / obj.h) {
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
      const smooth = c.shape?.smoothness || 0;
      const sourcePts = smooth > 0
        ? this._discretizeSmoothPolygon(c.shape.points, smooth)
        : c.shape.points;
      const pts = sourcePts.map(p => {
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
  // Ouvre l'image de la case dans Retouche avec un guide.
  // Si la case n'est pas rect ou que l'image est tournée, on
  // ouvre quand même mais sans guide (comme convenu Q4X).
  // ----------------------------------------------------------
  _openCaseImageInRetouche(caseId) {
    const c = this.store.getCase(caseId);
    if (!c) return;
    const obj = this._getCaseMonoImage(c);
    if (!obj) return;
    const asset = this.store.getAsset(obj.assetId);
    if (!asset || !asset.currentSrc) {
      this.showToast('Image introuvable dans l\'Album.');
      return;
    }

    const emit = (guide) => {
      this.eventBus.emit('retouche:open-request', {
        assetId: obj.assetId,
        guide: guide || null,
        source: 'Planche'
      });
    };

    const img = new Image();
    img.onload = () => {
      const nW = img.naturalWidth || 1;
      const nH = img.naturalHeight || 1;
      const guide = this._computeGuideForCaseImage(obj, c, nW, nH);
      emit(guide);
    };
    img.onerror = () => emit(null);
    img.src = asset.currentSrc;
  },

  // ----------------------------------------------------------
  // Ouvre TOUTES les images d'une case dans Retouche,
  // une par onglet.
  // ----------------------------------------------------------
  _openCaseImagesInRetouche(caseId) {
    const c = this.store.getCase(caseId);
    if (!c) return;
    const images = this._getCaseImages(c);
    if (images.length === 0) return;

    // Émet un événement par image. Retouche.js les ajoute en onglets.
    // On passe aussi caseId + objectId pour que Retouche puisse
    // mettre à jour l'objet d'origine si l'image est retouchée.
    for (const img of images) {
      this.eventBus.emit('retouche:open-request', {
        assetId: img.assetId,
        guide: null,
        source: 'Planche',
        caseId: caseId,
        objectId: img.id
      });
    }
  },

  // ----------------------------------------------------------
  // Panneau de propriétés
  // ----------------------------------------------------------
  renderProps() {
    const state = this.store.getState();

    // Mode multi-select : affichage du nombre de cases sélectionnées
    if (this._multiSelectMode) {
      if (this._multiSelection.size === 0) {
        this.propsContentEl.innerHTML = `<p class="info">Tracez un rectangle sur la page pour sélectionner des cases.</p>`;
        return;
      }
      const n = this._multiSelection.size;
      this.propsContentEl.innerHTML = `
        <h3 class="section">Sélection multiple</h3>
        <p class="info">${n} case${n > 1 ? 's' : ''} sélectionnée${n > 1 ? 's' : ''}.</p>
        <div class="prop-row" style="gap:6px;">
          <button id="multi-duplicate" style="flex:1;padding:6px;border:1px solid #dcdce0;border-radius:4px;background:#f0f0f3;cursor:pointer;font-size:12px;">⎘ Dupliquer</button>
          <button id="multi-delete" style="flex:1;padding:6px;border:1px solid #dcdce0;border-radius:4px;background:#f0f0f3;cursor:pointer;font-size:12px;">🗑 Supprimer</button>
        </div>
      `;
      const dupBtn = this.propsEl.querySelector('#multi-duplicate');
      if (dupBtn) dupBtn.addEventListener('click', () => this._duplicateSelectedCase());
      const delBtn = this.propsEl.querySelector('#multi-delete');
      if (delBtn) delBtn.addEventListener('click', () => this._deleteMultiSelection());
      return;
    }

    // Texte libre de page sélectionné → panneau dédié
    if (this.selectedPageTextId) {
      const page = this.store.getCurrentPage();
      const t = page && (page.texts || []).find(x => x.id === this.selectedPageTextId);
      if (t) {
        this._renderPageTextProps(t);
        return;
      }
    }

    const c = this.selectedCaseId ? this.store.getCase(this.selectedCaseId) : null;

    if (c) {
      // (Le bouton "Retoucher" a été retiré : c'est le bouton de
      //  l'espace Retouche dans la nav en bas qui s'illumine quand
      //  une case avec image est sélectionnée.)      // Le bouton "Retoucher" apparaît dès qu'il y a au moins une image.
      const caseImages = this._getCaseImages(c);
      const canRetouch = caseImages.length > 0;
      const retouchLabel = caseImages.length > 1
        ? `Retoucher les ${caseImages.length} images`
        : 'Retoucher l\'image';
      const xCm = this.store.pxToCm(c.x).toFixed(2);
      const yCm = this.store.pxToCm(c.y).toFixed(2);
      const wCm = this.store.pxToCm(c.w).toFixed(2);
      const hCm = this.store.pxToCm(c.h).toFixed(2);
      const radius = c.stroke?.radius || 0;

      this.propsContentEl.innerHTML = `
        <div class="planche-drawer${this._drawers.size ? '' : ' closed'}" data-drawer-id="size">
          <button class="planche-drawer-header" data-action="toggle-drawer" data-drawer-id="size" type="button">
            <span class="planche-drawer-arrow">▼</span>
            <span class="planche-drawer-title">Taille et position</span>
          </button>
          <div class="planche-drawer-body">
            <div class="prop-row"><label>X</label><input type="number" step="0.1" id="prop-x" value="${xCm}"><span class="unit">cm</span></div>
            <div class="prop-row"><label>Y</label><input type="number" step="0.1" id="prop-y" value="${yCm}"><span class="unit">cm</span></div>
            <div class="prop-row"><label>L</label><input type="number" step="0.1" id="prop-w" value="${wCm}"><span class="unit">cm</span></div>
            <div class="prop-row"><label>H</label><input type="number" step="0.1" id="prop-h" value="${hCm}"><span class="unit">cm</span></div>
          </div>
        </div>

        <div class="planche-drawer${this._drawers.contours ? '' : ' closed'}" data-drawer-id="contours">
          <button class="planche-drawer-header" data-action="toggle-drawer" data-drawer-id="contours" type="button">
            <span class="planche-drawer-arrow">▼</span>
            <span class="planche-drawer-title">Contours</span>
            <span class="planche-drawer-icon">▢</span>
          </button>
          <div class="planche-drawer-body">
            <div class="planche-subsection">
              <div class="planche-subsection-title">
                <span class="planche-icon-radius-dot"></span>
                Arrondi des coins
              </div>
              <div class="prop-row"><label>R</label><input type="number" step="1" min="0" id="prop-r" value="${radius}"><span class="unit">px</span></div>
            </div>
            <div class="planche-subsection">
              <div class="planche-subsection-title">Trait</div>
              <div class="prop-row"><label>Ép</label><input type="number" step="0.5" min="0" id="prop-stroke-width" value="${c.stroke?.width ?? 2}"><span class="unit">px</span></div>
              <div class="prop-row"><label>Co</label><input type="color" id="prop-stroke-color" value="${c.stroke?.color || '#1e1e2e'}" style="flex:1;padding:2px;height:28px;"></div>
              <div class="prop-row"><label>St</label>
                <select id="prop-stroke-style" style="flex:1;">
                  <option value="solid"  ${(c.stroke?.style || 'solid') === 'solid'  ? 'selected' : ''}>Solide</option>
                  <option value="dashed" ${c.stroke?.style === 'dashed' ? 'selected' : ''}>Tirets</option>
                  <option value="dotted" ${c.stroke?.style === 'dotted' ? 'selected' : ''}>Pointillés</option>
                  <option value="double" ${c.stroke?.style === 'double' ? 'selected' : ''}>Double</option>
                  <option value="brush" ${c.stroke?.style === 'brush' ? 'selected' : ''}>Pinceau</option>
                  <option value="none"   ${c.stroke?.style === 'none'   ? 'selected' : ''}>Aucun</option>
                </select>
              </div>
            </div>
          </div>
        </div>

        <!-- Tiroir FORME : bouton Sculpter + options de sculpture -->
        <div class="planche-drawer${this._drawers.forme ? '' : ' closed'}" data-drawer-id="forme">
          <button class="planche-drawer-header" data-action="toggle-drawer" data-drawer-id="forme" type="button">
            <span class="planche-drawer-arrow">▼</span>
            <span class="planche-drawer-title">Actions</span>
            <span class="planche-drawer-icon">◈</span>
          </button>
          <div class="planche-drawer-body">
            <!-- Bouton Sculpter (actif quand on est en mode sculpture) -->
            <div class="prop-row">
              <button id="prop-sculpt-toggle"
                      class="planche-props-sculpt-btn${this.sculptMode ? ' active' : ''}"
                      ${c.locked ? 'disabled' : ''}
                      title="${c.locked ? 'Case cadenassée — déverrouillez-la pour sculpter' : 'Entrer en mode sculpture sur la case'}">
                ✎ ${this.sculptMode ? 'Quitter la sculpture' : 'Sculpter la case'}
              </button>
            </div>
            <!-- Bouton Dupliquer (Ctrl+D en raccourci) -->
            <div class="prop-row">
              <button id="prop-duplicate-case"
                      title="Dupliquer la case sélectionnée (Ctrl+D)"
                      style="width:100%;padding:6px;border:1px solid #dcdce0;border-radius:4px;background:#f0f0f3;cursor:pointer;font-size:12px;">
                ⎘ Dupliquer la case
              </button>
            </div>
            <!-- Options de sculpture : visibles uniquement quand la forme
                 est un polygone (après au moins un passage en mode sculpture). -->
            ${c.shape?.type === 'polygon' ? `
            <div class="prop-row">
              <label>Dou</label>
              <input type="range" id="prop-smooth" min="0" max="100" step="1" value="${c.shape?.smoothness || 0}" style="flex:1;">
              <span class="unit" id="prop-smooth-val">${c.shape?.smoothness || 0}</span>
            </div>
            <div class="prop-row">
              <button id="prop-reset-shape" style="flex:1;padding:6px;border:1px solid #dcdce0;border-radius:4px;background:#f0f0f3;cursor:pointer;font-size:12px;">↺ ${c._originalShape === 'ellipse' ? "Revenir à l'ovale" : 'Revenir au rectangle'}</button>
            </div>
            ` : ''}
          </div>
        </div>

        ${c.shape?.type === 'ellipse' && c.arc ? `
        <h3 class="section">Arc</h3>
        <div class="prop-row">
          <button id="prop-arc-close" style="flex:1;padding:6px;border:1px solid #dcdce0;border-radius:4px;background:#f0f0f3;cursor:pointer;font-size:12px;">↺ Reformer l'ovale</button>
        </div>
        ${!c.arc.closeSector ? `
        <div class="prop-row">
          <button id="prop-arc-sector" style="flex:1;padding:6px;border:1px solid #dcdce0;border-radius:4px;background:#f0f0f3;cursor:pointer;font-size:12px;">▽ Fermer en secteur (camembert)</button>
        </div>
        ` : `
        <div class="prop-row">
          <button id="prop-arc-unsector" style="flex:1;padding:6px;border:1px solid #dcdce0;border-radius:4px;background:#f0f0f3;cursor:pointer;font-size:12px;">△ Rouvrir (arc simple)</button>
        </div>
        `}
        ` : ''}
        <!-- (Section "Forme" retirée : elle est intégrée dans le tiroir
             FORME ci-dessus, avec le bouton Sculpter et les options.) -->


      `;

      const commitCase = () => {
        const xCm = +this.propsEl.querySelector('#prop-x').value;
        const yCm = +this.propsEl.querySelector('#prop-y').value;
        const wCm = Math.max(0.5, +this.propsEl.querySelector('#prop-w').value);
        const hCm = Math.max(0.5, +this.propsEl.querySelector('#prop-h').value);

        const newX = Math.round(this.store.cmToPx(xCm));
        const newY = Math.round(this.store.cmToPx(yCm));
        const newW = Math.round(this.store.cmToPx(wCm));
        const newH = Math.round(this.store.cmToPx(hCm));

        const oldW = c.w;
        const oldH = c.h;
        const scaleX = oldW > 0 ? (newW / oldW) : 1;
        const scaleY = oldH > 0 ? (newH / oldH) : 1;

        if (scaleX !== 1 || scaleY !== 1) {
          const snapshot = this._snapshotContent(c);

          c.x = newX;
          c.y = newY;
          c.w = newW;
          c.h = newH;

          if (c.shape?.type === 'polygon' && c.shape.points?.length >= 3) {
            c.shape.points = c.shape.points.map(p => ({
              x: Math.round(p.x * scaleX),
              y: Math.round(p.y * scaleY)
            }));
          }

          this._scaleContent(c, snapshot, scaleX, scaleY);
        } else {
          c.x = newX;
          c.y = newY;
          c.w = newW;
          c.h = newH;
        }

        this.store.update(() => {});
        this.render(this.store.getState());
      };
      ['#prop-x','#prop-y','#prop-w','#prop-h'].forEach(sel => {
        this.propsEl.querySelector(sel).addEventListener('change', commitCase);
      });

      const arcCloseBtn = this.propsEl.querySelector('#prop-arc-close');
      if (arcCloseBtn) {
        arcCloseBtn.addEventListener('click', () => {
          this.store.update(() => { c.arc = null; });
          this.updateCasePath(c);
          this.refreshSelectionUI();
          this.renderProps();
          this.render(this.store.getState());
        });
      }
      const arcSectorBtn = this.propsEl.querySelector('#prop-arc-sector');
      if (arcSectorBtn) {
        arcSectorBtn.addEventListener('click', () => {
          this.store.update(() => {
            if (c.arc) c.arc.closeSector = true;
          });
          this.updateCasePath(c);
          this.refreshSelectionUI();
          this.renderProps();
          this.render(this.store.getState());
        });
      }
      const arcUnsectorBtn = this.propsEl.querySelector('#prop-arc-unsector');
      if (arcUnsectorBtn) {
        arcUnsectorBtn.addEventListener('click', () => {
          this.store.update(() => {
            if (c.arc) delete c.arc.closeSector;
          });
          this.updateCasePath(c);
          this.refreshSelectionUI();
          this.renderProps();
          this.render(this.store.getState());
        });
      }

      const commitRadius = () => {
        const r = Math.max(0, +this.propsEl.querySelector('#prop-r').value);
        const maxR = Math.min(c.w, c.h) / 2;
        if (!c.stroke) c.stroke = {};
        c.stroke.radius = Math.min(r, maxR);
        this.updateCasePath(c);
        this.refreshSelectionUI();
      };

      // --- Bouton Sculpter (toggle entrer/sortir du mode sculpture) ---
      const sculptToggle = this.propsEl.querySelector('#prop-sculpt-toggle');
      if (sculptToggle && !sculptToggle.disabled) {
        sculptToggle.addEventListener('click', () => {
          if (this.sculptMode) {
            // Quitter le mode sculpture : on repasse en mode poignées
            this.sculptMode = false;
            this.refreshSelectionUI();
            this.renderProps();
            this.render(this.store.getState());
          } else {
            // Entrer en mode sculpture (mêmes garde-fous que l'ancien bouton)
            if (!this.selectedCaseId) {
              this.showToast('Sélectionnez d\'abord une case à sculpter.');
              return;
            }
            const cc = this.store.getCase(this.selectedCaseId);
            if (!cc) return;
            if (cc.locked) {
              this.showToast('Déverrouille la case (bouton cadenas en bas-gauche) avant de la sculpter.');
              return;
            }
            this.enterSculptMode();
          }
        });
      }

      const resetBtn = this.propsEl.querySelector('#prop-reset-shape');
      if (resetBtn) {
        resetBtn.addEventListener('click', () => {
          const target = (c.shape?.type === 'ellipse' || c._originalShape === 'ellipse')
            ? 'ellipse'
            : 'rect';
          this.store.update(() => {
            if (target === 'ellipse') {
              c.shape = { type: 'ellipse' };
            } else {
              c.shape = { type: 'rect', smoothness: 0 };
            }
            delete c._originalShape;
            if (c.arc) c.arc = null;
          });
          this.updateCasePath(c);
          this.refreshSelectionUI();
          this.renderProps();
          this.render(this.store.getState());
        });
      }

      const smoothInput = this.propsEl.querySelector('#prop-smooth');
      if (smoothInput) {
        smoothInput.addEventListener('input', () => {
          if (!c.shape) c.shape = { type: 'rect', smoothness: 0 };
          c.shape.smoothness = +smoothInput.value;
          const label = this.propsEl.querySelector('#prop-smooth-val');
          if (label) label.textContent = smoothInput.value;
          this.updateCasePath(c);
        });
        smoothInput.addEventListener('change', () => {
          this.store.update(() => {});
        });
      }

      this.propsEl.querySelector('#prop-r').addEventListener('input', commitRadius);

      const commitStroke = () => {
        if (!c.stroke) c.stroke = {};
        c.stroke.width = Math.max(0, +this.propsEl.querySelector('#prop-stroke-width').value);
        c.stroke.color = this.propsEl.querySelector('#prop-stroke-color').value;
        c.stroke.style = this.propsEl.querySelector('#prop-stroke-style').value;
        this.updateCasePath(c);
        this.render(this.store.getState());
      };
      this.propsEl.querySelector('#prop-stroke-width').addEventListener('change', commitStroke);
      this.propsEl.querySelector('#prop-stroke-color').addEventListener('input', () => {
        if (!c.stroke) c.stroke = {};
        c.stroke.color = this.propsEl.querySelector('#prop-stroke-color').value;
        this.updateCasePath(c);
      });
      this.propsEl.querySelector('#prop-stroke-style').addEventListener('change', commitStroke);

      // (Handler du bouton Retoucher retiré — voir le HTML.)
      // Attache les écouteurs des tiroirs dynamiques
      this.propsContentEl.querySelectorAll('.planche-drawer-header').forEach(header => {
        header.addEventListener('click', () => {
          const id = header.dataset.drawerId;
          if (id) this._toggleDrawer(id);
        });
      });

      return;
    }
    // Page
    const p = this.store.getCurrentPage();
    if (!p) {
      this.propsContentEl.innerHTML = `<p class="info">Aucune page ouverte.</p>`;
      return;
    }
    const pxPerCm = this.store.cmToPx(1).toFixed(2);
    const { width: pxW, height: pxH } = this.store.getPagePx();

    this.propsContentEl.innerHTML = `
      <div class="planche-drawer${this._drawers.page ? '' : ' closed'}" data-drawer-id="page">
        <button class="planche-drawer-header" data-action="toggle-drawer" data-drawer-id="page" type="button">
          <span class="planche-drawer-arrow">▼</span>
          <span class="planche-drawer-title">Format et marges</span>
          <span class="planche-drawer-icon">📄</span>
        </button>
        <div class="planche-drawer-body">
         <div class="planche-subsection">
        <div class="planche-subsection-title">Taille de la page (en cm)</div>
        <div class="prop-row prop-row-2col">
          <label>L</label><input type="number" step="0.1" id="page-w" value="${p.widthCm}">
          <label>H</label><input type="number" step="0.1" id="page-h" value="${p.heightCm}">
        </div>
      </div>

      <div class="planche-subsection">
        <div class="planche-subsection-title">Résolution</div>
        <div class="prop-row">
          <select id="page-res" style="flex:1;">
            <option value="150" ${p.resolution === 150 ? 'selected' : ''}>150 dpi</option>
            <option value="200" ${p.resolution === 200 ? 'selected' : ''}>200 dpi</option>
            <option value="300" ${p.resolution === 300 ? 'selected' : ''}>300 dpi</option>
          </select>
        </div>
        <p class="info">1 cm = ${pxPerCm} px &nbsp;→&nbsp; page = ${pxW} × ${pxH} px</p>
      </div>

      <div class="planche-subsection">
        <div class="planche-subsection-title">Marges (en cm)</div>
        <div class="prop-row prop-row-2col">
          <label>Ht</label><input type="number" step="0.1" min="0" id="m-top" value="${p.margins.top}">
          <label>Bs</label><input type="number" step="0.1" min="0" id="m-bottom" value="${p.margins.bottom}">
        </div>
        <div class="prop-row prop-row-2col">
          <label>Gc</label><input type="number" step="0.1" min="0" id="m-left" value="${p.margins.left}">
          <label>Dt</label><input type="number" step="0.1" min="0" id="m-right" value="${p.margins.right}">
        </div>
      </div>
      </div>
      </div>

      <!-- Bouton "Modèles" : reprend l'apparence des en-têtes de
           tiroir (.planche-drawer-header) pour s'intégrer au panneau
           Propriétés. La flèche est → (action) plutôt que ▼ (toggle),
           pour indiquer qu'il ouvre une modale sans avoir de contenu
           à déplier. data-tool="layouts" est conservé pour que le
           handler de _openLayoutsModal() le retrouve. -->
      <button class="planche-templates-btn" data-tool="layouts" type="button" title="Choisir un modèle de mise en page">
        <span class="planche-templates-arrow">→</span>
        <span class="planche-templates-title">Modèles</span>
        <img src="assets/icon-templates.svg" alt="" class="planche-templates-icon">
      </button>

      <div class="planche-drawer${this._drawers.guides ? '' : ' closed'}" data-drawer-id="guides">
        <button class="planche-drawer-header" data-action="toggle-drawer" data-drawer-id="guides" type="button">
          <span class="planche-drawer-arrow">▼</span>
          <span class="planche-drawer-title">Guides</span>
          <span class="planche-drawer-icon">⊞</span>
        </button>
        <div class="planche-drawer-body">
          ${(!p.guides || ((p.guides.vertical?.length || 0) === 0 && (p.guides.horizontal?.length || 0) === 0)) ? `
            <p class="info" style="margin:4px 0;">Aucun guide. Tirez-en depuis les règles, ou ajoutez-en un ci-dessous.</p>
          ` : ''}
          ${(p.guides?.vertical || []).map((gx, idx) => `
            <div class="prop-row">
              <label title="Guide vertical" style="min-width:20px;text-align:center;">│</label>
              <input type="number" step="0.1" min="0" class="guide-v-input" data-guide-idx="${idx}" value="${this.store.pxToCm(gx).toFixed(2)}" style="flex:1;">
              <span class="unit">cm</span>
              <button class="guide-del-btn" data-guide-type="vertical" data-guide-idx="${idx}" title="Supprimer ce guide" style="width:24px;height:24px;padding:0;border:1px solid #dcdce0;border-radius:4px;background:#f0f0f3;cursor:pointer;font-size:12px;line-height:1;">🗑</button>
            </div>
          `).join('')}
          ${(p.guides?.horizontal || []).map((gy, idx) => `
            <div class="prop-row">
              <label title="Guide horizontal" style="min-width:20px;text-align:center;">─</label>
              <input type="number" step="0.1" min="0" class="guide-h-input" data-guide-idx="${idx}" value="${this.store.pxToCm(gy).toFixed(2)}" style="flex:1;">
              <span class="unit">cm</span>
              <button class="guide-del-btn" data-guide-type="horizontal" data-guide-idx="${idx}" title="Supprimer ce guide" style="width:24px;height:24px;padding:0;border:1px solid #dcdce0;border-radius:4px;background:#f0f0f3;cursor:pointer;font-size:12px;line-height:1;">🗑</button>
            </div>
          `).join('')}
          <!-- Toggle visibilité : œil ouvert = guides visibles,
               œil barré = guides masqués. Le texte du bouton reprend
               l'action disponible (cliquer pour masquer quand visible,
               cliquer pour afficher quand masqué), ce qui évite
               l'ambiguïté sur le sens du toggle. -->
          <div class="prop-row">
            <button id="guide-toggle-visibility" style="width:100%;padding:6px;border:1px solid #dcdce0;border-radius:4px;background:#f0f0f3;cursor:pointer;font-size:12px;display:flex;align-items:center;justify-content:center;gap:8px;">
              ${this.store.getCurrentPage()?.guides?.show === false
                ? `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>
                <span>Afficher les guides</span>`
                : `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>
                <span>Masquer les guides</span>`
              }
            </button>
          </div>
          <div class="prop-row" style="gap:6px;">
            <button id="guide-add-v" style="flex:1;padding:6px;border:1px solid #dcdce0;border-radius:4px;background:#f0f0f3;cursor:pointer;font-size:11px;">+ Guide vertical</button>
            <button id="guide-add-h" style="flex:1;padding:6px;border:1px solid #dcdce0;border-radius:4px;background:#f0f0f3;cursor:pointer;font-size:11px;">+ Guide horizontal</button>
          </div>
        </div>
      </div>
    `;

    // Attache les écouteurs des tiroirs (page + guides)
    this.propsContentEl.querySelectorAll('.planche-drawer-header').forEach(header => {
      header.addEventListener('click', () => {
        const id = header.dataset.drawerId;
        if (id) this._toggleDrawer(id);
      });
    });

    const commitPage = () => {
      this.store.update(() => {
        const p = this.store.getCurrentPage();
        if (!p) return;
        p.widthCm  = Math.max(1, +this.propsEl.querySelector('#page-w').value);
        p.heightCm = Math.max(1, +this.propsEl.querySelector('#page-h').value);
      });
      this.render(this.store.getState());
    };
    const commitRes = () => {
      this.store.update(() => {
        const p = this.store.getCurrentPage();
        if (p) p.resolution = +this.propsEl.querySelector('#page-res').value;
      });
      this.render(this.store.getState());
    };
    const commitMargins = () => {
      this.store.update(() => {
        const p = this.store.getCurrentPage();
        if (!p) return;
        p.margins.top    = Math.max(0, +this.propsEl.querySelector('#m-top').value);
        p.margins.bottom = Math.max(0, +this.propsEl.querySelector('#m-bottom').value);
        p.margins.left   = Math.max(0, +this.propsEl.querySelector('#m-left').value);
        p.margins.right  = Math.max(0, +this.propsEl.querySelector('#m-right').value);
      });
      this.updateMargins();
    };
    this.propsEl.querySelector('#page-w').addEventListener('change', commitPage);
    this.propsEl.querySelector('#page-h').addEventListener('change', commitPage);
    this.propsEl.querySelector('#page-res').addEventListener('change', commitRes);
    ['#m-top','#m-bottom','#m-left','#m-right'].forEach(sel => {
      this.propsEl.querySelector(sel).addEventListener('change', commitMargins);
    });

    // --- Guides : édition de la position (en cm) ---
    this.propsEl.querySelectorAll('.guide-v-input').forEach(inp => {
      inp.addEventListener('change', () => {
        const idx = +inp.dataset.guideIdx;
        const cm = +inp.value;
        if (isNaN(cm) || cm < 0) return;
        const { width } = this.store.getPagePx();
        const px = Math.max(0, Math.min(width, Math.round(this.store.cmToPx(cm))));
        this.store.update(() => {
          const pg = this.store.getCurrentPage();
          if (pg && pg.guides) pg.guides.vertical[idx] = px;
        });
      });
    });

    this.propsEl.querySelectorAll('.guide-h-input').forEach(inp => {
      inp.addEventListener('change', () => {
        const idx = +inp.dataset.guideIdx;
        const cm = +inp.value;
        if (isNaN(cm) || cm < 0) return;
        const { height } = this.store.getPagePx();
        const px = Math.max(0, Math.min(height, Math.round(this.store.cmToPx(cm))));
        this.store.update(() => {
          const pg = this.store.getCurrentPage();
          if (pg && pg.guides) pg.guides.horizontal[idx] = px;
        });
      });
    });

    // --- Guides : suppression ---
    this.propsEl.querySelectorAll('.guide-del-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const type = btn.dataset.guideType;
        const idx = +btn.dataset.guideIdx;
        this.store.update(() => {
          const pg = this.store.getCurrentPage();
          if (!pg || !pg.guides) return;
          if (type === 'vertical') pg.guides.vertical.splice(idx, 1);
          else pg.guides.horizontal.splice(idx, 1);
        });
      });
    });

    // --- Guides : ajout ---
    const addVBtn = this.propsEl.querySelector('#guide-add-v');
    if (addVBtn) {
      addVBtn.addEventListener('click', () => {
        this.store.update(() => {
          const pg = this.store.getCurrentPage();
          if (!pg) return;
          if (!pg.guides) pg.guides = { vertical: [], horizontal: [] };
          const { width } = this.store.getPagePx();
          pg.guides.vertical.push(Math.round(width / 2));
        });
      });
    }
    const addHBtn = this.propsEl.querySelector('#guide-add-h');
    if (addHBtn) {
      addHBtn.addEventListener('click', () => {
        this.store.update(() => {
          const pg = this.store.getCurrentPage();
          if (!pg) return;
          if (!pg.guides) pg.guides = { vertical: [], horizontal: [] };
          const { height } = this.store.getPagePx();
          pg.guides.horizontal.push(Math.round(height / 2));
        });
      });
    }

    // Toggle "Afficher / masquer les guides" (auto + manuels).
    // La méthode fait le toggle + store.update ; le render complet
    // est déclenché par store.subscribe côté app.js.
    const toggleGuidesBtn = this.propsEl.querySelector('#guide-toggle-visibility');
    if (toggleGuidesBtn) {
      toggleGuidesBtn.addEventListener('click', () => {
        this._toggleGuidesVisibility();
      });
    }
  },
  // ----------------------------------------------------------
  // Panneau Propriétés pour un texte libre de page.
  // ----------------------------------------------------------


  // ----------------------------------------------------------
  // Supprime un texte libre de page.
  // ----------------------------------------------------------

  // ----------------------------------------------------------
  // Path SVG
  // ----------------------------------------------------------
  buildPathD(c) {
    if (c.shape?.type === 'polygon' && c.shape.points?.length >= 3) {
      const smooth = c.shape.smoothness || 0;
      if (smooth > 0) {
        return this.buildSmoothPathD(c.shape.points, smooth);
      }
      const pts = c.shape.points.map(p => `${p.x},${p.y}`).join(' ');
      return `M ${pts} Z`;
    }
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
    const r = Math.min(c.stroke?.radius || 0, c.w / 2, c.h / 2);
    if (r <= 0) {
      return `M 0,0 L ${c.w},0 L ${c.w},${c.h} L 0,${c.h} Z`;
    }
    return `M ${r},0 L ${c.w - r},0 A ${r},${r} 0 0 1 ${c.w},${r} L ${c.w},${c.h - r} A ${r},${r} 0 0 1 ${c.w - r},${c.h} L ${r},${c.h} A ${r},${r} 0 0 1 0,${c.h - r} L 0,${r} A ${r},${r} 0 0 1 ${r},0 Z`;
  },

  buildSmoothPathD(points, smooth) {
    const n = points.length;
    if (n < 3) return '';
    const t = Math.max(0, Math.min(1, smooth / 100));

    const anchors = [];
    for (let i = 0; i < n; i++) {
      const curr = points[i];
      const prev = points[(i - 1 + n) % n];
      const next = points[(i + 1) % n];

      const midPrev = { x: (prev.x + curr.x) / 2, y: (prev.y + curr.y) / 2 };
      const midNext = { x: (curr.x + next.x) / 2, y: (curr.y + next.y) / 2 };

      const p = {
        x: curr.x * (1 - t) + (midPrev.x + midNext.x) / 2 * t,
        y: curr.y * (1 - t) + (midPrev.y + midNext.y) / 2 * t
      };
      anchors.push(p);
    }

    let d = `M ${anchors[0].x},${anchors[0].y}`;
    for (let i = 0; i < n; i++) {
      const a = anchors[i];
      const b = anchors[(i + 1) % n];
      const ctrl = points[(i + 1) % n];
      d += ` Q ${ctrl.x},${ctrl.y} ${b.x},${b.y}`;
    }
    d += ' Z';
    return d;
  },

    applyStrokeToPath(pathEl, stroke, zoom) {
    const s = stroke || DEFAULT_STROKE;
    const scale = 1;

    // Épaisseur : 0 doit produire 0 (pas de trait), pas 1 par défaut.
    // (L'ancien code faisait (s.width || 1), ce qui transformait 0 en 1
    // et laissait un encadrement visible même quand l'utilisateur mettait
    // l'épaisseur à 0 dans les Propriétés.)
    const lw = (typeof s.width === 'number') ? s.width : 1;

    // Cas sans trait : width <= 0 ou style = 'none'
    if (lw <= 0 || s.style === 'none') {
      pathEl.setAttribute('stroke', 'none');
      pathEl.setAttribute('stroke-width', '0');
      pathEl.removeAttribute('stroke-dasharray');
      pathEl.setAttribute('opacity', '1');
      return;
    }

    pathEl.setAttribute('stroke', s.color || '#1e1e2e');
    pathEl.setAttribute('stroke-width', lw * scale);

    switch (s.style) {
      case 'dashed':
        pathEl.setAttribute('stroke-dasharray', `${8 * scale} ${6 * scale}`);
        break;
      case 'dotted':
        pathEl.setAttribute('stroke-dasharray', `${2 * scale} ${4 * scale}`);
        pathEl.setAttribute('stroke-linecap', 'round');
        break;
      case 'brush':
        pathEl.setAttribute('stroke-dasharray', 'none');
        pathEl.setAttribute('stroke-linecap', 'round');
        pathEl.setAttribute('stroke-linejoin', 'round');
        pathEl.setAttribute('opacity', '0.9');
        pathEl.setAttribute('stroke-width', lw * 1.6 * scale);
        break;
      case 'double': {
        pathEl.setAttribute('stroke-dasharray', 'none');
        pathEl.setAttribute('stroke-linecap', 'butt');
        pathEl.setAttribute('stroke-linejoin', 'round');
        pathEl.setAttribute('opacity', '1');
        pathEl.setAttribute('stroke-width', lw * 2.4 * scale);
        break;
      }
      case 'solid':
      default:
        pathEl.setAttribute('stroke-dasharray', 'none');
        pathEl.setAttribute('stroke-linecap', 'butt');
        pathEl.setAttribute('opacity', '1');
    }
  },

  updateCasePath(c) {
    const g = this.svgLayer.querySelector(`.planche-case-g[data-case-id="${c.id}"]`);
    if (!g) return;
    g.setAttribute('transform', `translate(${c.x} ${c.y})`);

    const path = g.querySelector('.planche-case-path');
    if (path) {
      path.setAttribute('d', this.buildPathD(c));
      this.applyStrokeToPath(path, c.stroke, this.zoom);
    }

    const path2 = g.querySelector('.planche-case-path-2');
    if (path2) {
      if (c.stroke?.style === 'double') {
        const w = (typeof c.stroke.width === 'number' && c.stroke.width >= 0) ? c.stroke.width : 1;
        path2.style.display = '';
        path2.setAttribute('d', this.buildPathD(c));
        path2.setAttribute('fill', 'none');
        path2.setAttribute('stroke', '#ffffff');
        path2.setAttribute('stroke-width', w * 0.8);
        path2.setAttribute('opacity', '1');
        path2.removeAttribute('transform');
      } else {
        path2.style.display = 'none';
      }
    }
  },

  buildStrokeD(points, smoothness) {
    if (!points || points.length < 2) return '';

    if (!smoothness || smoothness <= 0) {
      let d = `M ${points[0].x},${points[0].y}`;
      for (let i = 1; i < points.length; i++) {
        d += ` L ${points[i].x},${points[i].y}`;
      }
      return d;
    }

    const t = Math.max(0, Math.min(1, smoothness / 100));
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
    d += ` L ${pts[n - 1].x},${pts[n - 1].y}`;
    return d;
  },

  // ----------------------------------------------------------
  // Construit le "d" d'une forme (rectangle, ovale, ligne)
  // ----------------------------------------------------------
   buildShapeD(obj) {
    // Si la forme a été sculptée, on rend le polygone à la place
    if (obj.sculpt?.points && obj.sculpt.points.length >= 3) {
      const absPts = obj.sculpt.points.map(p => ({
        x: obj.x1 + p.x,
        y: obj.y1 + p.y
      }));
      const str = absPts.map(p => `${p.x},${p.y}`).join(' ');
      return `M ${str} Z`;
    }

    const a = { x: obj.x1, y: obj.y1 };
    const b = { x: obj.x2, y: obj.y2 };
    const kind = obj.shape;
    const radius = obj.radius || 0;

    if (kind === 'line') {
      return `M ${a.x},${a.y} L ${b.x},${b.y}`;
    }
    if (kind === 'rect') {
      const x = Math.min(a.x, b.x);
      const y = Math.min(a.y, b.y);
      const w = Math.abs(b.x - a.x);
      const h = Math.abs(b.y - a.y);
      const r = Math.min(radius, w / 2, h / 2);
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

      // Gestion de l'arc (comme dans comp.js)
      if (obj.arc && typeof obj.arc.startAngle === 'number' && typeof obj.arc.endAngle === 'number') {
        const startRad = (obj.arc.startAngle * Math.PI) / 180;
        const endRad = (obj.arc.endAngle * Math.PI) / 180;

        const sx = cx + Math.cos(startRad) * rx;
        const sy = cy + Math.sin(startRad) * ry;
        const ex = cx + Math.cos(endRad) * rx;
        const ey = cy + Math.sin(endRad) * ry;

        let delta = obj.arc.endAngle - obj.arc.startAngle;
        while (delta < 0) delta += 360;
        while (delta >= 360) delta -= 360;

        const largeArc = delta > 180 ? 1 : 0;

        if (delta === 0 || delta >= 359.999) {
          return `M ${cx - rx},${cy} A ${rx},${ry} 0 1 0 ${cx + rx},${cy} A ${rx},${ry} 0 1 0 ${cx - rx},${cy} Z`;
        }

        let d = `M ${sx},${sy} A ${rx},${ry} 0 ${largeArc} 1 ${ex},${ey}`;
        if (obj.arc.closeSector) d += ' Z';
        return d;
      }

      return `M ${cx - rx},${cy} A ${rx},${ry} 0 1 0 ${cx + rx},${cy} A ${rx},${ry} 0 1 0 ${cx - rx},${cy} Z`;
    }
        return '';
  },

  // ----------------------------------------------------------
  // Ajoute un filtre de flou individuel à un élément SVG
  // ----------------------------------------------------------
  _attachBlurFilter(el, obj) {
    const filterId = 'planche-blur-' + obj.id;
    let filter = this.svgLayer.querySelector('#' + filterId);
    if (!filter) {
      filter = document.createElementNS(SVG_NS, 'filter');
      filter.setAttribute('id', filterId);
      filter.setAttribute('x', '-100%');
      filter.setAttribute('y', '-100%');
      filter.setAttribute('width', '300%');
      filter.setAttribute('height', '300%');
      const blur = document.createElementNS(SVG_NS, 'feGaussianBlur');
      blur.setAttribute('stdDeviation', obj.blur || 0);
      filter.appendChild(blur);
      const defs = this.svgLayer.querySelector('defs');
      if (defs) defs.appendChild(filter);
    } else {
      const blur = filter.querySelector('feGaussianBlur');
      if (blur) blur.setAttribute('stdDeviation', obj.blur || 0);
    }
    el.setAttribute('filter', `url(#${filterId})`);
  },
  // ----------------------------------------------------------
  // Rendu d'une bulle pour les cases de Planche.
  // Délègue la construction du path aux méthodes de CompModule
  // (qui gère les 5 formes : oval, rect, thought, free, star,
  // ainsi que la sculpture et la queue).
  // Retourne un <g> prêt à être ajouté au layer parent.
  // ----------------------------------------------------------
  _renderBubble(obj) {
    const NS = SVG_NS;
    const g = document.createElementNS(NS, 'g');
    g.setAttribute('class', 'planche-bubble-g');

    const cx = obj.w / 2;
    const cy = obj.h / 2;
    g.setAttribute('transform',
      `translate(${obj.x} ${obj.y}) translate(${cx} ${cy}) rotate(${obj.rotation || 0}) translate(${-cx} ${-cy})`);

    // Références raccourcies vers les helpers de CompModule
    const C = CompModule;
    const lw = obj.lineWidth ?? 2;
    const fillColor = obj.fillTransparent ? 'none' : (obj.fillColor || '#ffffff');

    // Calcule la queue (q1, q2, tip) selon la forme de la bulle
    const tailData = C._computeBubbleTailData(obj);

    // --- Cas prioritaire : bulle sculptée (sauf thought) ---
    if (obj.sculpt?.points && obj.sculpt.points.length >= 3 && obj.shape !== 'thought') {
      let d;
      if (obj.tail && tailData && tailData.q1 && tailData.q2 && tailData.tip) {
        d = C._buildSculptedBubbleWithTail(obj, tailData.q1, tailData.q2, tailData.tip);
      } else {
        d = C._buildBubbleSculptedPath(obj);
      }
      const fillPath = document.createElementNS(NS, 'path');
      fillPath.setAttribute('d', d);
      fillPath.setAttribute('fill', fillColor);
      fillPath.setAttribute('stroke', 'none');
      fillPath.style.pointerEvents = 'none';
      g.appendChild(fillPath);
      C._appendBubbleStroke(g, d, obj);
      this._appendBubbleText(g, obj);
      return g;
    }

    // --- Bulle libre ---
    if (obj.shape === 'free') {
      let d;
      if (obj.sculptPoints) {
        d = C._buildBubbleSculptedPath(obj);
      } else if (obj.tail && tailData && tailData.q1 && tailData.q2 && tailData.tip) {
        d = C._buildFreeBubbleWithTail(obj, tailData.q1, tailData.q2, tailData.tip);
      } else {
        d = C._buildFreePath(obj);
      }
      const fillPath = document.createElementNS(NS, 'path');
      fillPath.setAttribute('d', d);
      fillPath.setAttribute('fill', fillColor);
      fillPath.setAttribute('stroke', 'none');
      fillPath.style.pointerEvents = 'none';
      g.appendChild(fillPath);
      C._appendBubbleStroke(g, d, obj);
      this._appendBubbleText(g, obj);
      return g;
    }

    // --- Bulle étoilée ---
    if (obj.shape === 'star') {
      const N = Math.max(4, Math.min(20, obj.starCount || 10));
      const depth = Math.max(0.2, Math.min(0.8, obj.starDepth ?? 0.5));
      const jitter = Math.max(0, Math.min(0.5, obj.starJitter ?? 0));
      const rx = obj.w / 2;
      const ry = obj.h / 2;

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
        d = `M ${poly[0].x},${poly[0].y}`;
        for (let i = 1; i < poly.length; i++) {
          d += ` L ${poly[i].x},${poly[i].y}`;
        }
        d += ' Z';
      }

      const fillPath = document.createElementNS(NS, 'path');
      fillPath.setAttribute('d', d);
      fillPath.setAttribute('fill', fillColor);
      fillPath.setAttribute('stroke', 'none');
      fillPath.style.pointerEvents = 'none';
      g.appendChild(fillPath);
      C._appendBubbleStroke(g, d, obj);
      this._appendBubbleText(g, obj);
      return g;
    }

    // --- Bulle pensée (nuage + points) ---
    if (obj.shape === 'thought') {
      const dots = C._buildThoughtDots(obj);
      for (const dot of dots) {
        const c = document.createElementNS(NS, 'circle');
        c.setAttribute('cx', dot.x);
        c.setAttribute('cy', dot.y);
        c.setAttribute('r', dot.r);
        c.setAttribute('fill', fillColor);
        c.setAttribute('stroke', obj.strokeColor || '#1e1e2e');
        c.setAttribute('stroke-width', lw);
        c.style.pointerEvents = 'none';
        g.appendChild(c);
      }

      const d = C._buildThoughtPath(obj);

      const fillPath = document.createElementNS(NS, 'path');
      fillPath.setAttribute('d', d);
      fillPath.setAttribute('fill', fillColor);
      fillPath.setAttribute('stroke', 'none');
      fillPath.style.pointerEvents = 'none';
      g.appendChild(fillPath);
      C._appendBubbleStroke(g, d, obj);
      this._appendBubbleText(g, obj);
      return g;
    }

    // --- Bulle avec queue (rect ou oval) ---
    if (obj.tail && tailData && tailData.q1 && tailData.q2 && tailData.tip) {
      if (obj.shape === 'rect') {
        C._buildRectBubbleWithTail(g, obj, tailData.q1, tailData.q2, tailData.tip, lw);
        // _buildRectBubbleWithTail gère le fill en dur à #ffffff + le stroke.
        // On corrige le fill si besoin après coup :
        if (fillColor !== '#ffffff') {
          const fillPath = g.querySelector('path[stroke="none"]');
          if (fillPath) fillPath.setAttribute('fill', fillColor);
        }
      } else {
        const d = C._buildBubbleSilhouettePath(obj, tailData.q1, tailData.q2, tailData.tip);
        const fillPath = document.createElementNS(NS, 'path');
        fillPath.setAttribute('d', d);
        fillPath.setAttribute('fill', fillColor);
        fillPath.setAttribute('stroke', 'none');
        fillPath.style.pointerEvents = 'none';
        g.appendChild(fillPath);
        C._appendBubbleStroke(g, d, obj);
      }
      this._appendBubbleText(g, obj);
      return g;
    }

    // --- Pas de queue : forme simple ---
    if (obj.shape === 'rect') {
      const r = Math.max(0, Math.min(obj.radius || 0, Math.min(obj.w, obj.h) * 0.45));
      const d = C._buildShapePath('rect', { x: 0, y: 0 }, { x: obj.w, y: obj.h }, r);
      const fillPath = document.createElementNS(NS, 'path');
      fillPath.setAttribute('d', d);
      fillPath.setAttribute('fill', fillColor);
      fillPath.setAttribute('stroke', 'none');
      fillPath.style.pointerEvents = 'none';
      g.appendChild(fillPath);
      C._appendBubbleStroke(g, d, obj);
    } else {
      const d = C._buildShapePath('ellipse', { x: 0, y: 0 }, { x: obj.w, y: obj.h }, 0, null);
      const fillPath = document.createElementNS(NS, 'path');
      fillPath.setAttribute('d', d);
      fillPath.setAttribute('fill', fillColor);
      fillPath.setAttribute('stroke', 'none');
      fillPath.style.pointerEvents = 'none';
      g.appendChild(fillPath);
      C._appendBubbleStroke(g, d, obj);
    }

    this._appendBubbleText(g, obj);
    return g;
  },

  // ----------------------------------------------------------
  // Ajoute le foreignObject de texte à une bulle.
  // Reprend la logique du bloc bulle d'origine.
  // ----------------------------------------------------------
  _appendBubbleText(g, obj) {
    const bubbleHasText = (obj.textHtml && obj.textHtml.trim()) || (obj.text && obj.text.trim());
    if (!bubbleHasText) return;
    const NS = SVG_NS;
    const fo = document.createElementNS(NS, 'foreignObject');
    fo.setAttribute('x', 0);
    fo.setAttribute('y', 0);
    fo.setAttribute('width', obj.w);
    fo.setAttribute('height', obj.h);

    const div = document.createElement('div');
    div.setAttribute('xmlns', 'http://www.w3.org/1999/xhtml');
    const ts = obj.textStyle || {
      fontFamily: 'system-ui', fontSize: 16, color: '#1e1e2e',
      bold: false, italic: false, underline: false, align: 'center'
    };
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
    `;
    if (obj.textHtml && obj.textHtml.trim()) {
      div.innerHTML = obj.textHtml;
    } else {
      div.textContent = obj.text;
    }
    fo.appendChild(div);
    g.appendChild(fo);
  },
   buildCaseContent(c, clipId) {
    const NS = SVG_NS;
    const g = document.createElementNS(NS, 'g');
    g.setAttribute('class', 'planche-case-content');
    if (clipId) g.setAttribute('clip-path', `url(#${clipId})`);

    const layers = [...(c.layers || [])].sort((a, b) => a.order - b.order);
    for (const layer of layers) {
      if (layer.visible === false) continue;

      const gLayer = document.createElementNS(NS, 'g');
      gLayer.setAttribute('opacity', layer.opacity ?? 1);

      for (const obj of layer.objects || []) {
        // Objet caché : on ne le dessine pas dans Planche non plus,
        // pour rester cohérent avec Comp.
        if (obj.visible === false) continue;

        if (obj.type === 'image') {
          const a = this.store.getAsset(obj.assetId);
          const href = obj.inlineSrc || (a ? a.currentSrc : '');
          if (!href) continue;

          // Calcule la chaîne de filtres CSS une fois pour toutes.
          const f = obj.filters || {};
          const parts = [];
          if (f.brightness != null && f.brightness !== 100) parts.push(`brightness(${f.brightness}%)`);
          if (f.contrast != null && f.contrast !== 100)     parts.push(`contrast(${f.contrast}%)`);
          if (f.saturate != null && f.saturate !== 100)     parts.push(`saturate(${f.saturate}%)`);
          if (f.blur != null && f.blur > 0)                 parts.push(`blur(${f.blur}px)`);
          if (f.grayscale) parts.push(`grayscale(100%)`);
          if (f.sepia) parts.push(`sepia(80%)`);

          const rot = obj.rotation || 0;
          const sx = obj.flipH ? -1 : 1;
          const sy = obj.flipV ? -1 : 1;
          const needsTransform = (rot !== 0 || sx !== 1 || sy !== 1);

          const img = document.createElementNS(NS, 'image');
          img.setAttribute('preserveAspectRatio', obj.stretched ? 'none' : 'xMidYMid meet');
          img.setAttributeNS('http://www.w3.org/1999/xlink', 'href', href);
          img.setAttribute('href', href);
          img.setAttribute('opacity', obj.opacity ?? 1);
          img.setAttribute('pointer-events', 'none');
          if (parts.length) img.style.filter = parts.join(' ');

          if (needsTransform) {
            // Le <g> porte la transformation (translate x,y → rotation/flip
            // autour du centre de l'image). L'image est alors en (0,0) pour
            // que la rotation se fasse autour du bon point.
            const gImg = document.createElementNS(NS, 'g');
            const cx = obj.w / 2;
            const cy = obj.h / 2;
            gImg.setAttribute('transform',
              `translate(${obj.x} ${obj.y}) translate(${cx} ${cy}) scale(${sx} ${sy}) rotate(${rot}) translate(${-cx} ${-cy})`);
            img.setAttribute('x', 0);
            img.setAttribute('y', 0);
            img.setAttribute('width', obj.w);
            img.setAttribute('height', obj.h);
            gImg.appendChild(img);
            gLayer.appendChild(gImg);
          } else {
            img.setAttribute('x', obj.x);
            img.setAttribute('y', obj.y);
            img.setAttribute('width', obj.w);
            img.setAttribute('height', obj.h);
            gLayer.appendChild(img);
          }

        } else if (obj.type === 'stroke') {
          const path = document.createElementNS(NS, 'path');
          let d = this.buildStrokeD(obj.points, obj.smoothness || 0);
          if (obj.closed && !d.trim().endsWith('Z')) d += ' Z';
          path.setAttribute('d', d);
          path.setAttribute('fill', (obj.closed && obj.fill && obj.fill !== 'none') ? obj.fill : 'none');
          path.setAttribute('stroke', obj.color || '#1e1e2e');
          const _lw = obj.width || 3;
          path.setAttribute('stroke-width', _lw);
          path.setAttribute('stroke-linecap', 'round');
          path.setAttribute('stroke-linejoin', 'round');

          // Style de trait : même rendu que dans Comp (cohérence
          // entre édition et affichage final). Rétrocompat via ||.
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
            path.setAttribute('stroke-opacity', '0.9');
          } else if (_st === 'none') {
            path.setAttribute('stroke', 'none');
          }

          path.setAttribute('opacity', obj.opacity ?? 1);
          if (obj.blur && obj.blur > 0) {
            this._attachBlurFilter(path, obj);
          }
          gLayer.appendChild(path);

        } else if (obj.type === 'shape') {
          const path = document.createElementNS(NS, 'path');
          path.setAttribute('d', this.buildShapeD(obj));
          path.setAttribute('fill', obj.fill && obj.fill !== 'none' ? obj.fill : 'none');
          path.setAttribute('stroke', obj.color || '#1e1e2e');
          const _lw = obj.width || 3;
          path.setAttribute('stroke-width', _lw);
          path.setAttribute('stroke-linecap', 'round');
          path.setAttribute('stroke-linejoin', 'round');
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
          path.setAttribute('opacity', obj.opacity ?? 1);
          if (obj.blur && obj.blur > 0) {
            this._attachBlurFilter(path, obj);
          }
          gLayer.appendChild(path);

        } else if (obj.type === 'text') {

          const gText = document.createElementNS(NS, 'g');
          gText.setAttribute('transform',
            `translate(${obj.x} ${obj.y}) translate(${obj.w / 2} ${obj.h / 2}) rotate(${obj.rotation || 0}) translate(${-obj.w / 2} ${-obj.h / 2})`);
          gText.setAttribute('opacity', obj.opacity ?? 1);

          const fo = document.createElementNS(NS, 'foreignObject');
          fo.setAttribute('x', 0);
          fo.setAttribute('y', 0);
          fo.setAttribute('width', obj.w);
          fo.setAttribute('height', obj.h);
          fo.style.pointerEvents = 'none';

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
            justify-content: center;
            align-items: stretch;
            text-align: ${ts.align};
            padding: 4px;
            box-sizing: border-box;
            font-family: ${ts.fontFamily}, sans-serif;
            font-size: ${ts.fontSize}px;
            color: ${ts.color};
            font-weight: ${ts.bold ? '700' : '400'};
            font-style: ${ts.italic ? 'italic' : 'normal'};
            text-decoration: ${ts.underline ? 'underline' : 'none'};
            line-height: 1.2;
            white-space: pre-wrap;
            overflow-wrap: anywhere;
            word-break: break-word;
            overflow: hidden;
          `;

          if (obj.textHtml && obj.textHtml.trim()) {
            div.innerHTML = obj.textHtml;
          } else if (obj.text && obj.text.trim()) {
            div.textContent = obj.text;
          }

          fo.appendChild(div);
          gText.appendChild(fo);
          gLayer.appendChild(gText);

        } else if (obj.type === 'bubble') {
          const gBubble = this._renderBubble(obj);
          gLayer.appendChild(gBubble);

        } else if (obj.type === 'emanata') {
          // Rendu d'une émanata dans Planche, identique à Comp.
          // Structure : un <g> externe porte la position et la rotation
          // (dans l'espace objet w×h), un <g> interne porte la mise à
          // l'échelle viewBox → objet.
          const def = EMANATAS.find(e => e.id === obj.emanataId);
          if (!def) continue;

          const vb = def.viewBox.split(/\s+/).map(Number);
          const vbX = vb[0] || 0;
          const vbY = vb[1] || 0;
          const vbW = vb[2] || 100;
          const vbH = vb[3] || 100;

          const gEman = document.createElementNS(NS, 'g');
          const rot = obj.rotation || 0;
          const cx = obj.w / 2;
          const cy = obj.h / 2;
          gEman.setAttribute('transform',
            `translate(${obj.x} ${obj.y}) translate(${cx} ${cy}) rotate(${rot}) translate(${-cx} ${-cy})`);
          gEman.setAttribute('opacity', obj.opacity ?? 1);

          const gScale = document.createElementNS(NS, 'g');
          const sx = obj.w / vbW;
          const sy = obj.h / vbH;
          gScale.setAttribute('transform',
            `translate(${-vbX * sx} ${-vbY * sy}) scale(${sx} ${sy})`);

          // 1) Silhouette extérieure (contour) — remplissage avec la
          //    couleur de trait. Sans ce path, la goutte n'aurait pas
          //    son liseré noir, l'éclair n'aurait pas sa bordure.
          if (def.outer) {
            const pOuter = document.createElementNS(NS, 'path');
            pOuter.setAttribute('d', def.outer);
            pOuter.setAttribute('fill', obj.strokeColor || def.defaultStroke || '#414547');
            pOuter.setAttribute('stroke', obj.strokeColor || def.defaultStroke || '#414547');
            pOuter.setAttribute('stroke-width', obj.lineWidth || 2);
            pOuter.setAttribute('stroke-linejoin', 'round');
            pOuter.setAttribute('stroke-linecap', 'round');
            // Le stroke garde son épaisseur en px réels, quelle que
            // soit la taille de l'émanata (lineWidth est exprimé en
            // pixels visuels, pas en unités viewBox).
            pOuter.setAttribute('vector-effect', 'non-scaling-stroke');
            gScale.appendChild(pOuter);
          }

          // 2) Forme intérieure (remplissage coloré) — sauf si
          //    fillTransparent (l'utilisateur ne veut que la silhouette).
          if (!obj.fillTransparent && def.inner) {
            const pInner = document.createElementNS(NS, 'path');
            pInner.setAttribute('d', def.inner);
            pInner.setAttribute('fill', obj.fillColor || def.defaultFill || '#87d6cd');
            pInner.setAttribute('stroke', 'none');
            gScale.appendChild(pInner);
          }

          gEman.appendChild(gScale);
          gLayer.appendChild(gEman);
        }
      }

      g.appendChild(gLayer);
    }
    return g;
  },

  // ----------------------------------------------------------
  // Génère et affiche les miniatures des pages
  // ----------------------------------------------------------
  _renderPageThumbnails() {
    const container = this.container.querySelector('#planche-current-page-container');
    if (!container) return;

    const pages = [...(this.store.getState().pages || [])];
    const currentPageId = this.store.getState().currentPageId;

    pages.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));

    const currentIndex = pages.findIndex(p => p.id === currentPageId);
    const currentPage = currentIndex >= 0 ? pages[currentIndex] : null;

    container.innerHTML = '';
    if (!currentPage) {
      container.innerHTML = '<p style="font-size:11px;color:#888;font-style:italic;text-align:center;">Aucune page</p>';
      return;
    }

    // Wrapper horizontal : contient les deux flèches + la zone
    // miniature+badge au centre. Le badge doit pouvoir déborder
    // sous la miniature, donc il reste dans un sous-wrapper
    // (.planche-page-badge-wrap) qui n'est pas en overflow:hidden.
    const nav = document.createElement('div');
    nav.className = 'planche-pages-nav';

    // --- Flèche "page précédente" ---
    // Désactivée si on est déjà sur la première page.
    const prevBtn = document.createElement('button');
    prevBtn.type = 'button';
    prevBtn.className = 'planche-page-nav-btn';
    prevBtn.setAttribute('aria-label', 'Page précédente');
    prevBtn.title = 'Page précédente';
    prevBtn.textContent = '‹';
    if (currentIndex === 0) {
      prevBtn.disabled = true;
    } else {
      prevBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const P = (await import('../core/persistence.js')).Persistence;
        await P.openPage(pages[currentIndex - 1].id);
        // Le render global est déclenché par store.subscribe (app.js),
        // qui rappelle _renderPageThumbnails et met à jour la miniature
        // et le badge. Pas besoin de re-render local.
      });
    }
    nav.appendChild(prevBtn);

    // --- Zone centrale : miniature + badge ---
    const wrap = document.createElement('div');
    wrap.className = 'planche-page-badge-wrap';

    const thumb = this._buildPageThumb(currentPage, currentIndex);
    wrap.appendChild(thumb);

    const badge = document.createElement('div');
    badge.className = 'planche-page-badge';
    badge.textContent = `Page ${currentIndex + 1} / ${pages.length}`;
    wrap.appendChild(badge);

    thumb.style.cursor = 'pointer';
    thumb.title = "Voir toutes les pages";
    thumb.addEventListener('click', () => {
      this._openPagesModal();
    });

    nav.appendChild(wrap);

    // --- Flèche "page suivante" ---
    // Désactivée si on est sur la dernière page.
    const nextBtn = document.createElement('button');
    nextBtn.type = 'button';
    nextBtn.className = 'planche-page-nav-btn';
    nextBtn.setAttribute('aria-label', 'Page suivante');
    nextBtn.title = 'Page suivante';
    nextBtn.textContent = '›';
    if (currentIndex >= pages.length - 1) {
      nextBtn.disabled = true;
    } else {
      nextBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const P = (await import('../core/persistence.js')).Persistence;
        await P.openPage(pages[currentIndex + 1].id);
      });
    }
    nav.appendChild(nextBtn);

    container.appendChild(nav);
  },

async _openPagesModal() {
    // Ferme une éventuelle modale déjà ouverte
    document.querySelectorAll('.planche-pages-modal-backdrop').forEach(el => el.remove());

    const state = this.store.getState();
    const pages = [...(state.pages || [])].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    const currentPageId = state.currentPageId;

    // État local du drag, recréé à chaque ouverture.
    // - active : vrai tant qu'un drag est en cours (ou vient de finir,
    //   le tick suivant) → bloque les clicks parasites.
    // - sourceId : id de la page en cours de déplacement.
    const dragState = { active: false, sourceId: null };

    // Id de la page en cours de renommage (null = aucune).
    // Sert à :
    //  - bloquer l'ouverture de la page au clic pendant l'édition ;
    //  - éviter qu'une édition soit interrompue par un re-render
    //    déclenché par un drag ou un autre event.
    let editingPageId = null;

    const backdrop = document.createElement('div');
    backdrop.className = 'planche-pages-modal-backdrop';

    backdrop.innerHTML = `
      <div class="planche-pages-modal">
        <div class="planche-pages-modal-header">
          <h3>Pages de l'histoire</h3>
          <button class="planche-pages-modal-close" title="Fermer">✕</button>
        </div>
        <div class="planche-pages-modal-body">
          <p class="planche-pages-modal-hint">
            💡 Faites glisser une page pour changer son ordre dans l'histoire.
            La barre jaune indique où elle sera insérée.
          </p>
          <div class="planche-pages-modal-grid"></div>
        </div>
        <div class="planche-pages-modal-footer">
          <button class="planche-pages-modal-new">＋ Nouvelle page</button>
        </div>
      </div>
    `;

    const close = () => {
      if (typeof window.__closeModalAnimated === 'function') {
        window.__closeModalAnimated(backdrop, () => {
          backdrop.remove();
          window.removeEventListener('keydown', onKeyDown);
        });
      } else {
        backdrop.remove();
        window.removeEventListener('keydown', onKeyDown);
      }
    };

    const onKeyDown = (e) => {
      if (e.key === 'Escape') close();
    };
    window.addEventListener('keydown', onKeyDown);

    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) close();
    });

    backdrop.querySelector('.planche-pages-modal-close').addEventListener('click', close);

    // Peuple la grille
    const grid = backdrop.querySelector('.planche-pages-modal-grid');

    // Nettoie les indicateurs visuels de drop sur toutes les cartes.
    // Appelée en fin de drag, en cas d'annulation (dragend), ou
    // avant un nouveau dragover pour ne pas accumuler les classes.
    const cleanupDropIndicators = () => {
      grid.querySelectorAll('.planche-page-modal-card').forEach(c => {
        c.classList.remove('drag-source', 'drop-before', 'drop-after');
      });
    };

    const renderGrid = () => {
      grid.innerHTML = '';
      // On relit currentPageId à chaque render : la page courante
      // peut avoir changé depuis l'ouverture de la modale (suppression,
      // création, ou navigation dans un autre onglet). Utiliser une
      // variable capturée une fois pour toutes risquerait d'afficher
      // le badge "active" sur une page fantôme après suppression.
      const liveCurrentPageId = this.store.getState().currentPageId;

      if (pages.length === 0) {
        grid.innerHTML = '<p style="color:var(--fg-inactive);font-style:italic;text-align:center;grid-column:1/-1;">Aucune page.</p>';
        return;
      }

      pages.forEach((page, index) => {
        const isCurrent = page.id === liveCurrentPageId;

        const card = document.createElement('div');
        card.className = `planche-page-modal-card${isCurrent ? ' active' : ''}`;
        card.dataset.pageId = page.id;
        // Rend la carte draggable pour le réordonnancement.
        // Les listeners drag sont attachés plus bas.
        card.draggable = true;

        // Miniature : on réutilise _buildPageThumb (déjà éprouvée)
        const thumb = this._buildPageThumb(page, index);
        thumb.style.cursor = 'pointer';
        card.appendChild(thumb);

        // Nom de la page (éditable au double-clic)
        const name = document.createElement('div');
        name.className = 'planche-page-modal-name';
        name.textContent = page.name || `Page ${index + 1}`;
        name.title = 'Double-cliquez pour renommer';
        // On bloque le clic simple sur le nom : sans ça, le 1er clic
        // d'un double-clic remonterait au card et ouvrirait la page
        // (puis fermerait la modale) avant que le dblclick ne puisse
        // arriver. Résultat : impossible de renommer.
        name.addEventListener('click', (e) => {
          e.stopPropagation();
        });

        // Double-clic → édition in-place du nom.
        name.addEventListener('dblclick', (e) => {
          e.stopPropagation();
          e.preventDefault();
          // Sécurité : si une édition est déjà en cours sur une
          // autre carte (double-clic rapide sur deux noms), on
          // l'abandonne proprement. Simple : on ne permet qu'une
          // édition à la fois.
          if (editingPageId !== null) return;
          startRename();
        });

        // Fonction locale (closure sur `page`, `card`, `name`).
        // Déclarée ici plutôt qu'au niveau de _openPagesModal pour
        // capturer facilement les références à la carte courante.
        function startRename() {
          editingPageId = page.id;

          // Empêche le drag de la carte pendant la saisie : sinon
          // un double-clic trop appuyé déclenche un drag au lieu
          // du rename (comportement natif du navigateur).
          card.draggable = false;

          const originalText = page.name || `Page ${index + 1}`;
          const input = document.createElement('input');
          input.type = 'text';
          input.value = originalText;
          input.className = 'planche-page-modal-name-input';
          // Évite que cliquer dans l'input remonte au card et
          // déclenche l'ouverture de la page.
          input.addEventListener('click', (ev) => ev.stopPropagation());
          input.addEventListener('mousedown', (ev) => ev.stopPropagation());
          // Le double-clic dans l'input ne doit pas non plus se
          // propager (certains navigateurs réémettent un dblclick).
          input.addEventListener('dblclick', (ev) => ev.stopPropagation());

          name.textContent = '';
          name.appendChild(input);
          input.focus();
          input.select();

          let settled = false;

          const finish = async (commit) => {
            if (settled) return;
            settled = true;

            const newName = input.value.trim();

            // Nettoyage DOM : on restaure toujours le texte brut,
            // le re-render éventuel se chargera du reste.
            name.textContent = originalText;
            card.draggable = true;
            editingPageId = null;

            // Pas de changement, ou nom vide → on ne persiste pas
            // et on re-render juste (le nom peut avoir été modifié
            // par une autre source entre temps).
            if (!commit || !newName || newName === originalText) {
              renderGrid();
              return;
            }

            try {
              const P = (await import('../core/persistence.js')).Persistence;
              const ok = await P.renamePage(page.id, newName);
              if (!ok) {
                console.warn('[planche] renamePage a échoué');
              }
            } catch (err) {
              console.error('[planche] erreur renamePage', err);
            }

            // Re-render : `page` a été muté en place par renamePage,
            // donc textContent est à jour, mais on rafraîchit aussi
            // le numéro et la classe `active` au cas où.
            renderGrid();
          };

          input.addEventListener('blur', () => finish(true));
          input.addEventListener('keydown', (ev) => {
            if (ev.key === 'Enter') {
              ev.preventDefault();
              input.blur();
            } else if (ev.key === 'Escape') {
              ev.preventDefault();
              // Annule sans commit (restaure le texte d'origine).
              finish(false);
              // Note : on n'appelle pas input.blur() car finish
              // a déjà retiré l'input du DOM → le blur ne se
              // produirait pas. finish() s'occupe du re-render.
            }
          });
        }

        card.appendChild(name);

        // Numéro
        const num = document.createElement('div');
        num.className = 'planche-page-modal-num';
        num.textContent = `Page ${index + 1}`;
        card.appendChild(num);

        // ---- Bouton "Supprimer cette page" ----
        // Placé en absolute dans le coin supérieur droit de la carte.
        // `draggable=false` empêche le drag de démarrer depuis ce
        // bouton (sinon un clic un peu long déclencherait un drag
        // de la carte). Les stopPropagation évitent que le clic
        // remonte au card et ouvre la page.
        const deleteBtn = document.createElement('button');
        deleteBtn.type = 'button';
        deleteBtn.className = 'planche-page-modal-delete';
        deleteBtn.title = 'Supprimer cette page';
        deleteBtn.textContent = '✕';
        deleteBtn.draggable = false;
        deleteBtn.addEventListener('mousedown', (ev) => ev.stopPropagation());
        deleteBtn.addEventListener('dragstart', (ev) => ev.preventDefault());
        deleteBtn.addEventListener('click', async (ev) => {
          ev.stopPropagation();
          ev.preventDefault();

          // Garde-fou : impossible de supprimer la dernière page.
          if (pages.length <= 1) {
            alert('Impossible de supprimer la dernière page.');
            return;
          }

          // Détecte si la page contient quelque chose. On ne descend
          // pas dans les layers/cases : si `cases.length > 0` ou
          // `texts.length > 0`, la page est considérée non vide
          // quel que soit le contenu exact.
          const casesCount = page.cases?.length || 0;
          const textsCount = page.texts?.length || 0;
          const isEmpty = casesCount === 0 && textsCount === 0;

          const pageLabel = page.name || `Page ${index + 1}`;
          let msg;
          if (isEmpty) {
            msg = `Supprimer « ${pageLabel} » ?`;
          } else {
            const parts = [];
            if (casesCount) parts.push(`${casesCount} case${casesCount > 1 ? 's' : ''}`);
            if (textsCount) parts.push(`${textsCount} texte${textsCount > 1 ? 's' : ''}`);
            msg =
              `Supprimer « ${pageLabel} » ?\n\n` +
              `Cette page contient ${parts.join(' et ')}. ` +
              `Cette action est irréversible.`;
          }

          if (!confirm(msg)) return;

          try {
            const P = (await import('../core/persistence.js')).Persistence;
            const ok = await P.deletePage(page.id);
            if (!ok) {
              console.warn('[planche] deletePage a échoué');
              return;
            }
          } catch (err) {
            console.error('[planche] erreur deletePage', err);
            return;
          }

          // Recharge la liste locale et re-render la grille.
          const newState = this.store.getState();
          const newPages = [...(newState.pages || [])].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
          pages.length = 0;
          pages.push(...newPages);
          renderGrid();
        });
        card.appendChild(deleteBtn);

        // ---- Clic : ouvre la page (ou ferme si déjà courante) ----
        // Le garde-fou `dragState.active` évite qu'un drop un peu
        // brutal déclenche aussi l'ouverture de la page cible.
        card.addEventListener('click', async () => {
          if (dragState.active) return;
          if (page.id === this.store.getState().currentPageId) {
            close();
            return;
          }
          const P = (await import('../core/persistence.js')).Persistence;
          await P.openPage(page.id);
          close();
        });

        // ---- Drag & drop : réordonnancement des pages ----
        // Technique identique à bibliotheque.js : un <div> invisible
        // sert de "ghost image" pour éviter l'icône de fichier par
        // défaut du navigateur (qui met parfois du temps à charger
        // une vraie Image).
        card.addEventListener('dragstart', (e) => {
          dragState.active = true;
          dragState.sourceId = page.id;
          card.classList.add('drag-source');
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', page.id);
          const blank = document.createElement('div');
          blank.style.cssText = 'position:fixed;top:-1000px;left:-1000px;width:1px;height:1px;opacity:0;pointer-events:none;';
          document.body.appendChild(blank);
          e.dataTransfer.setDragImage(blank, 0, 0);
          setTimeout(() => blank.remove(), 0);
        });

        card.addEventListener('dragend', () => {
          card.classList.remove('drag-source');
          cleanupDropIndicators();
          // Laisse le temps à un éventuel click parasite d'être
          // bloqué (le click qui suit un dragend arrive dans le
          // même tick, avant ce setTimeout 0).
          setTimeout(() => {
            dragState.active = false;
            dragState.sourceId = null;
          }, 0);
        });

        card.addEventListener('dragover', (e) => {
          if (!dragState.active || dragState.sourceId === page.id) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = 'move';
          // Indicateur "avant" (gauche) ou "après" (droite) selon la
          // position horizontale de la souris. On raisonne sur X car
          // la barre visuelle est verticale (cf. CSS) : la gauche de
          // la carte = insertion avant, la droite = insertion après.
          const rect = card.getBoundingClientRect();
          const before = (e.clientX - rect.left) < rect.width / 2;
          grid.querySelectorAll('.planche-page-modal-card').forEach(c => {
            if (c === card) return;
            c.classList.remove('drop-before', 'drop-after');
          });
          card.classList.toggle('drop-before', before);
          card.classList.toggle('drop-after', !before);
        });

        card.addEventListener('dragleave', (e) => {
          // Ne nettoie que si on quitte vraiment la carte (pas un
          // enfant). `relatedTarget` est null quand on sort de la
          // fenêtre, ou pointe vers l'élément survolé sinon.
          if (card.contains(e.relatedTarget)) return;
          card.classList.remove('drop-before', 'drop-after');
        });

        card.addEventListener('drop', async (e) => {
          if (!dragState.active || dragState.sourceId === page.id) return;
          e.preventDefault();
          e.stopPropagation();

          const rect = card.getBoundingClientRect();
          const before = (e.clientX - rect.left) < rect.width / 2;

          const sourceId = dragState.sourceId;
          const targetId = page.id;

          // Reconstruit l'ordre cible : retire la source, insère
          // avant ou après la cible selon la position du curseur.
          const newOrderIds = pages.map(p => p.id);
          const fromIdx = newOrderIds.indexOf(sourceId);
          if (fromIdx === -1) return;
          newOrderIds.splice(fromIdx, 1);
          const targetIdx = newOrderIds.indexOf(targetId);
          if (targetIdx === -1) return;
          const insertAt = before ? targetIdx : targetIdx + 1;
          newOrderIds.splice(insertAt, 0, sourceId);

          // Coupe `active` tout de suite : si le navigateur émet un
          // click après le drop (edge case Firefox), il sera bloqué
          // par le garde-fou du handler click.
          dragState.active = false;
          dragState.sourceId = null;
          cleanupDropIndicators();

          const P = (await import('../core/persistence.js')).Persistence;
          const ok = await P.reorderPages(newOrderIds);
          if (!ok) {
            console.warn('[planche] reorderPages a échoué, ordre inchangé');
            return;
          }

          // Recharge la liste locale depuis le store (source de vérité)
          // puis redessine la grille pour refléter les nouveaux numéros.
          const newState = this.store.getState();
          const newPages = [...(newState.pages || [])].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
          pages.length = 0;
          pages.push(...newPages);
          renderGrid();
        });

        grid.appendChild(card);
      });
    };

    renderGrid();

    // Bouton "Nouvelle page"
    backdrop.querySelector('.planche-pages-modal-new').addEventListener('click', async () => {
      const P = (await import('../core/persistence.js')).Persistence;
      await P.createPage();
      // Rafraîchit la liste (le store a changé)
      const newState = this.store.getState();
      const newPages = [...(newState.pages || [])].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
      pages.length = 0;
      pages.push(...newPages);
      renderGrid();
    });

    document.body.appendChild(backdrop);
  },

  // ----------------------------------------------------------
  // Affiche la pile des cases de la page courante, du haut
  // de l'empilement vers le bas (zIndex décroissant), avec des
  // boutons ▲▼ pour réordonner chaque case.
  // ----------------------------------------------------------
   // ----------------------------------------------------------
  // Affiche la pile de cases en 3D (vue de dessus) et les actions
  // ----------------------------------------------------------
  _renderCaseStack() {
    const listEl = this.container.querySelector('.planche-case-stack-list');
    if (!listEl) return;

    const page = this.store.getCurrentPage();
    const cases = page ? (page.cases || []) : [];

    if (!cases.length) {
      listEl.innerHTML = '<div class="planche-case-stack-empty">(aucune case)</div>';
      return;
    }

    // Tri : du haut de l'empilement (zIndex élevé) vers le bas.
    const sorted = [...cases].sort((a, b) => {
      const az = (typeof a.zIndex === 'number') ? a.zIndex : 0;
      const bz = (typeof b.zIndex === 'number') ? b.zIndex : 0;
      if (az !== bz) return bz - az;   // décroissant
      return cases.indexOf(a) - cases.indexOf(b);
    });

    // La carte 0 est la plus haute. Pour l'effet 3D, on translate
    // les cartes vers le bas/gauche et on réduit leur échelle.
    let cardsHtml = '';
    sorted.forEach((c, i) => {
      const isSel = (c.id === this.selectedCaseId);
      
      // Décalage 3D : on rapproche les cases au maximum (4px X, 6px Y, -15px Z)
      const ty = i * 6;
      const tx = i * -3;
      const tz = i * -15;
      const scale = 1 - (i * 0.04);
      const zIndex = sorted.length - i;
      const num = i + 1;

      const pathD = this.buildPathD(c);

      // Mini-SVG très simplifié (contour seul + fond translucide)
      const svg = `
        <svg viewBox="0 0 ${c.w} ${c.h}" preserveAspectRatio="xMidYMid meet" style="width:100%; height:100%; display:block; border-radius:4px; overflow:hidden; pointer-events:none;">
          <rect x="0" y="0" width="${c.w}" height="${c.h}" fill="#ffffff" opacity="0.06"/>
          <path d="${pathD}" fill="none" stroke="currentColor" stroke-width="2" vector-effect="non-scaling-stroke" />
        </svg>
      `;

      cardsHtml += `
        <div class="planche-case-stack-card${isSel ? ' active' : ''}" 
             data-case-id="${c.id}"
             data-index="${num}"
             style="transform: translate(${tx}px, ${ty}px) translateZ(${tz}px) scale(${scale}); z-index: ${zIndex};">
          ${svg}
        </div>
      `;
    });

    // Boutons d'action pour la case sélectionnée (ou la première par défaut)
    const activeCase = this.store.getCase(this.selectedCaseId) || sorted[0];
    const activeIdx = sorted.findIndex(c => c.id === activeCase.id);
    const canMoveUp = activeIdx > 0;
    const canMoveDown = activeIdx < sorted.length - 1;
    const isHidden = !!activeCase.hidden;

    const actionsHtml = `
      <div class="planche-case-stack-actions">
        <button class="stack-btn" data-action="move-up" title="Monter" ${canMoveUp ? '' : 'disabled'}>▲</button>
        <button class="stack-btn" data-action="move-down" title="Descendre" ${canMoveDown ? '' : 'disabled'}>▼</button>
        <button class="stack-btn eye" data-action="toggle-visible" title="${isHidden ? 'Afficher' : 'Cacher'}">${isHidden ? '🚫' : '👁'}</button>
      </div>
    `;

    listEl.innerHTML = `
      <div class="planche-case-stack-3d-wrap">
        <div class="planche-case-stack-3d">
          ${cardsHtml}
        </div>
        ${actionsHtml}
      </div>
    `;

    // Branchement des événements
    listEl.querySelectorAll('.planche-case-stack-card').forEach(card => {
      card.addEventListener('click', (e) => {
        e.stopPropagation();
        this.selectCase(card.dataset.caseId);
      });
    });

    const upBtn = listEl.querySelector('[data-action="move-up"]');
    if (upBtn) upBtn.addEventListener('click', (e) => { e.stopPropagation(); this._moveCaseZ(activeCase.id, +1); });
    
    const downBtn = listEl.querySelector('[data-action="move-down"]');
    if (downBtn) downBtn.addEventListener('click', (e) => { e.stopPropagation(); this._moveCaseZ(activeCase.id, -1); });
    
    const eyeBtn = listEl.querySelector('[data-action="toggle-visible"]');
    if (eyeBtn) eyeBtn.addEventListener('click', (e) => { e.stopPropagation(); this._toggleCaseVisibility(activeCase.id); });
  },

  // ----------------------------------------------------------
  // Construit un SVG propre représentant le contenu d'une page
  // (n'importe laquelle, courante ou non). Utilisé pour les
  // miniatures de la modale et du couloir.
  // ----------------------------------------------------------
  _buildPagePreviewSvg(page) {
    const res = page.resolution || 200;
    const pageW = Math.round((page.widthCm * res) / 2.54);
    const pageH = Math.round((page.heightCm * res) / 2.54);

    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('xmlns', SVG_NS);
    svg.setAttribute('viewBox', `0 0 ${pageW} ${pageH}`);
    svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');

    // Fond blanc
    const bg = document.createElementNS(SVG_NS, 'rect');
    bg.setAttribute('x', 0);
    bg.setAttribute('y', 0);
    bg.setAttribute('width', pageW);
    bg.setAttribute('height', pageH);
    bg.setAttribute('fill', '#ffffff');
    svg.appendChild(bg);

    // Styles critiques (car les classes CSS de planche.css ne
    // sont pas forcément appliquées dans un SVG détaché).
    const styleEl = document.createElementNS(SVG_NS, 'style');
    styleEl.textContent = `
      .planche-case-path { fill: none; stroke-linejoin: round; }
      .planche-case-path-2 { fill: none; }
      foreignObject { overflow: visible; }
      image { pointer-events: none; }
    `;
    svg.appendChild(styleEl);

    // Cases, triées par zIndex croissant
    const sortedCases = [...(page.cases || [])].sort((a, b) => {
      const az = typeof a.zIndex === 'number' ? a.zIndex : 0;
      const bz = typeof b.zIndex === 'number' ? b.zIndex : 0;
      if (az !== bz) return az - bz;
      return (page.cases || []).indexOf(a) - (page.cases || []).indexOf(b);
    });

    for (const c of sortedCases) {
      const g = document.createElementNS(SVG_NS, 'g');
      g.setAttribute('transform', `translate(${c.x} ${c.y})`);

      // Définition du clip pour cette case
      const clipId = 'preview-clip-' + c.id + '-' + Math.random().toString(36).slice(2, 6);
      const defs = document.createElementNS(SVG_NS, 'defs');
      const cp = document.createElementNS(SVG_NS, 'clipPath');
      cp.setAttribute('id', clipId);
      cp.setAttribute('clipPathUnits', 'userSpaceOnUse');
      const shp = document.createElementNS(SVG_NS, 'path');
      shp.setAttribute('d', this.buildPathD(c));
      cp.appendChild(shp);
      defs.appendChild(cp);
      svg.appendChild(defs);

      // Contenu (images, tracés, formes, textes, bulles)
      const content = this.buildCaseContent(c, clipId);
      g.appendChild(content);

      // Contour de la case
      if (c.stroke?.style !== 'none' && (c.stroke?.width ?? 2) > 0) {
        const path = document.createElementNS(SVG_NS, 'path');
        path.setAttribute('d', this.buildPathD(c));
        path.setAttribute('fill', 'none');
        path.setAttribute('stroke', c.stroke?.color || '#1e1e2e');
        path.setAttribute('stroke-width', c.stroke?.width ?? 2);
        path.setAttribute('stroke-linejoin', 'round');
        g.appendChild(path);
      }

      svg.appendChild(g);
    }

    // Textes libres de la page (hors cases)
    for (const t of (page.texts || [])) {
      const g = document.createElementNS(SVG_NS, 'g');
      g.setAttribute('transform',
        `translate(${t.x} ${t.y}) translate(${t.w / 2} ${t.h / 2}) rotate(${t.rotation || 0}) translate(${-t.w / 2} ${-t.h / 2})`);
      g.setAttribute('opacity', t.opacity ?? 1);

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
      g.appendChild(fo);
      svg.appendChild(g);
    }

    return svg;
  },

    // ----------------------------------------------------------
  // Construit une vignette de page (utilisé dans la colonne
  // de gauche et dans le tiroir de navigation).
  // ----------------------------------------------------------
  _buildPageThumb(page, index) {
    const thumb = document.createElement('div');
    const isCurrent = page.id === this.store.getState().currentPageId;
    thumb.className = 'planche-thumb' + (isCurrent ? ' active' : '');
    thumb.dataset.pageId = page.id;
    thumb.title = `${page.name || 'Sans titre'} (${page.cases?.length || 0} cases)`;

    // Numéro de la page
    const num = document.createElement('span');
    num.className = 'planche-thumb-num';
    num.textContent = index + 1;
    thumb.appendChild(num);

    // Aperçu de la page : SVG complet avec le contenu réel
    // (images, cases, contours, textes). Voir _buildPagePreviewSvg.
    const preview = this._buildPagePreviewSvg(page);
    preview.setAttribute('class', 'planche-thumb-preview');
    thumb.appendChild(preview);

    // Le clic sur la miniature est géré par _renderPageThumbnails
    // (pour l'ouverture de la modale à l'Étape 2).
    return thumb;
  },
  
  // ----------------------------------------------------------
// Dessine les guides (lignes violettes en pointillés) de la
// page courante, avec un débordement de 20 px dans la zone
// grise autour de la page.
// ----------------------------------------------------------
_renderGuidesLayer() {
  if (!this.guidesLayer) return;

  // Vide complètement le SVG avant de redessiner
  while (this.guidesLayer.firstChild) {
    this.guidesLayer.removeChild(this.guidesLayer.firstChild);
  }

  const page = this.store.getCurrentPage();
  if (!page || !page.guides) return;

  // === Toggle général "afficher les guides" ===
  // page.guides.show est optionnel : absent = visible par défaut.
  // Un seul clic sur l'œil du tiroir Guides met tout à false (auto
  // ET manuels, cf. décision D4). On sort donc sans rien dessiner,
  // et les zones cliquables des manuels disparaissent avec le reste.
  if (page.guides.show === false) return;

  const { width, height } = this.store.getPagePx();
  const PAD = 300;   // ⚠️ doit être identique à celui de applyPageSize
  const HIT = 14;    // largeur des zones cliquables

  const makeLine = (x1, y1, x2, y2) => {
    const line = document.createElementNS(SVG_NS, 'line');
    line.setAttribute('x1', x1);
    line.setAttribute('y1', y1);
    line.setAttribute('x2', x2);
    line.setAttribute('y2', y2);
    line.setAttribute('stroke', '#7c3aed');
    line.setAttribute('stroke-width', '2');
    line.setAttribute('stroke-dasharray', '8 5');
    line.setAttribute('vector-effect', 'non-scaling-stroke');
    line.setAttribute('pointer-events', 'none');
    return line;
  };

  const makeHit = (x, y, w, h, orientation, idx) => {
    const rect = document.createElementNS(SVG_NS, 'rect');
    rect.setAttribute('x', x);
    rect.setAttribute('y', y);
    rect.setAttribute('width', w);
    rect.setAttribute('height', h);
    rect.setAttribute('fill', 'transparent');
    rect.setAttribute('pointer-events', 'all');
    rect.style.cursor = orientation === 'vertical' ? 'ew-resize' : 'ns-resize';
    rect.addEventListener('mousedown', (e) => {
      this._startGuideMove(e, orientation, idx);
    });
    return rect;
  };

  // === Guides AUTO (issus des cases) ===
  // Calculés à la volée depuis page.cases (décision D2 : pas de
  // persistance). Les 4 bords de chaque case sont collectés dans des
  // Set pour dédupliquer (deux cases partageant le même bord = un
  // seul guide). Arrondi au pixel pour éviter les doublons flottants.
  // Style gris clair fin non-interactif (décision D3), dessinés EN
  // PREMIER pour que les manuels les recouvrent et que leurs zones
  // cliquables restent au-dessus.
  const autoVerticals = new Set();
  const autoHorizontals = new Set();
  for (const c of (page.cases || [])) {
    if (c.hidden) continue;
    autoVerticals.add(Math.round(c.x));
    autoVerticals.add(Math.round(c.x + c.w));
    autoHorizontals.add(Math.round(c.y));
    autoHorizontals.add(Math.round(c.y + c.h));
  }
  for (const x of autoVerticals) {
    const line = document.createElementNS(SVG_NS, 'line');
    line.setAttribute('x1', x);
    line.setAttribute('y1', -PAD);
    line.setAttribute('x2', x);
    line.setAttribute('y2', height + PAD);
    line.setAttribute('stroke', '#dc2626');
    line.setAttribute('stroke-width', '2');
    line.setAttribute('stroke-dasharray', '2 4');
    line.setAttribute('vector-effect', 'non-scaling-stroke');
    line.setAttribute('pointer-events', 'none');
    this.guidesLayer.appendChild(line);
  }
  for (const y of autoHorizontals) {
    const line = document.createElementNS(SVG_NS, 'line');
    line.setAttribute('x1', -PAD);
    line.setAttribute('y1', y);
    line.setAttribute('x2', width + PAD);
    line.setAttribute('y2', y);
    line.setAttribute('stroke', '#dc2626');
    line.setAttribute('stroke-width', '2');
    line.setAttribute('stroke-dasharray', '2 4');
    line.setAttribute('vector-effect', 'non-scaling-stroke');
    line.setAttribute('pointer-events', 'none');
    this.guidesLayer.appendChild(line);
  }

  // === Guides MANUELS (violet, draggables — comportement inchangé) ===
  // Guides verticaux
  page.guides.vertical.forEach((x, idx) => {
    const line = makeLine(x, -PAD, x, height + PAD);
    line.setAttribute('data-guide-type', 'vertical');
    line.setAttribute('data-guide-idx', idx);
    this.guidesLayer.appendChild(line);
    this.guidesLayer.appendChild(makeHit(x - HIT / 2, -PAD, HIT, PAD, 'vertical', idx));
    this.guidesLayer.appendChild(makeHit(x - HIT / 2, height, HIT, PAD, 'vertical', idx));
  });

  // Guides horizontaux
  page.guides.horizontal.forEach((y, idx) => {
    const line = makeLine(-PAD, y, width + PAD, y);
    line.setAttribute('data-guide-type', 'horizontal');
    line.setAttribute('data-guide-idx', idx);
    this.guidesLayer.appendChild(line);
    this.guidesLayer.appendChild(makeHit(-PAD, y - HIT / 2, PAD, HIT, 'horizontal', idx));
    this.guidesLayer.appendChild(makeHit(width, y - HIT / 2, PAD, HIT, 'horizontal', idx));
  });
},

// ----------------------------------------------------------
// Bascule la visibilité des guides (auto + manuels) sur la
// page courante. L'état est stocké dans page.guides.show et
// persiste avec la page (décision D5 : par page, pas global).
//   undefined → visible (défaut, pour ne pas migrer les vieilles pages)
//   false     → masqué
//   true      → visible
// ----------------------------------------------------------
_toggleGuidesVisibility() {
  this.store.update(() => {
    const pg = this.store.getCurrentPage();
    if (!pg) return;
    if (!pg.guides) pg.guides = { vertical: [], horizontal: [] };
    pg.guides.show = pg.guides.show === false ? true : false;
  });
  // Le re-render complet est déclenché par store.subscribe (app.js)
  // → PlancheModule.render() → _renderGuidesLayer() + _renderProps().
  // Le bouton œil et son libellé sont recréés à chaque renderProps.
},

_startGuideDrag(e, orientation) {
  e.preventDefault();
  e.stopPropagation();

  const preview = document.createElement('div');
  preview.style.cssText = `
    position: fixed;
    z-index: 99999;
    pointer-events: none;
    opacity: 0.75;
  `;
  if (orientation === 'vertical') {
    preview.style.top = '0';
    preview.style.height = '100vh';
    preview.style.width = '0';
    preview.style.borderLeft = '1px dashed #a855f7';
    preview.style.left = e.clientX + 'px';
  } else {
    preview.style.left = '0';
    preview.style.width = '100vw';
    preview.style.height = '0';
    preview.style.borderTop = '1px dashed #a855f7';
    preview.style.top = e.clientY + 'px';
  }
  document.body.appendChild(preview);

  const previousUserSelect = document.body.style.userSelect;
  document.body.style.userSelect = 'none';

  const onMove = (ev) => {
    if (orientation === 'vertical') {
      preview.style.left = ev.clientX + 'px';
    } else {
      preview.style.top = ev.clientY + 'px';
    }
  };

  const onUp = (ev) => {
    window.removeEventListener('mousemove', onMove);
    window.removeEventListener('mouseup', onUp);
    window.removeEventListener('keydown', onKey);
    document.body.style.userSelect = previousUserSelect;
    preview.remove();

    const pageRect = this.pageEl.getBoundingClientRect();
    const { width, height } = this.store.getPagePx();

    if (orientation === 'vertical') {
      if (ev.clientX < pageRect.left || ev.clientX > pageRect.right) return;
      const pageX = Math.round((ev.clientX - pageRect.left) / this.zoom);
      if (pageX < 0 || pageX > width) return;

      this.store.update(() => {
        const p = this.store.getCurrentPage();
        if (!p) return;
        if (!p.guides) p.guides = { vertical: [], horizontal: [] };
        if (!p.guides.vertical.includes(pageX)) {
          p.guides.vertical.push(pageX);
        }
      });
    } else {
      if (ev.clientY < pageRect.top || ev.clientY > pageRect.bottom) return;
      const pageY = Math.round((ev.clientY - pageRect.top) / this.zoom);
      if (pageY < 0 || pageY > height) return;

      this.store.update(() => {
        const p = this.store.getCurrentPage();
        if (!p) return;
        if (!p.guides) p.guides = { vertical: [], horizontal: [] };
        if (!p.guides.horizontal.includes(pageY)) {
          p.guides.horizontal.push(pageY);
        }
      });
    }
  };

  const onKey = (ev) => {
    if (ev.key === 'Escape') {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      window.removeEventListener('keydown', onKey);
      document.body.style.userSelect = previousUserSelect;
      preview.remove();
    }
  };

  window.addEventListener('mousemove', onMove);
  window.addEventListener('mouseup', onUp);
  window.addEventListener('keydown', onKey);
},

_startGuideMove(e, orientation, idx) {
  e.preventDefault();
  e.stopPropagation();

  const page = this.store.getCurrentPage();
  if (!page || !page.guides) return;

  const pageRect = this.pageEl.getBoundingClientRect();
  let currentPos = orientation === 'vertical'
    ? page.guides.vertical[idx]
    : page.guides.horizontal[idx];

  const lineEl = this.guidesLayer.querySelector(
    `[data-guide-type="${orientation}"][data-guide-idx="${idx}"]`
  );
  const origStroke = lineEl ? lineEl.getAttribute('stroke') : null;
  const origWidth  = lineEl ? lineEl.getAttribute('stroke-width') : null;
  if (lineEl) {
    lineEl.setAttribute('stroke', '#9333ea');
    lineEl.setAttribute('stroke-width', '3');
  }

  const prevCursor = document.body.style.cursor;
  document.body.style.cursor = orientation === 'vertical' ? 'ew-resize' : 'ns-resize';

  const onMove = (ev) => {
    if (orientation === 'vertical') {
      currentPos = Math.round((ev.clientX - pageRect.left) / this.zoom);
      if (lineEl) {
        lineEl.setAttribute('x1', currentPos);
        lineEl.setAttribute('x2', currentPos);
      }
    } else {
      currentPos = Math.round((ev.clientY - pageRect.top) / this.zoom);
      if (lineEl) {
        lineEl.setAttribute('y1', currentPos);
        lineEl.setAttribute('y2', currentPos);
      }
    }
  };

  const onUp = (ev) => {
    window.removeEventListener('mousemove', onMove);
    window.removeEventListener('mouseup', onUp);
    document.body.style.cursor = prevCursor;

    if (lineEl) {
      lineEl.setAttribute('stroke', origStroke);
      lineEl.setAttribute('stroke-width', origWidth);
    }

    const isOutside =
      (orientation === 'vertical' &&
        (ev.clientX < pageRect.left || ev.clientX > pageRect.right)) ||
      (orientation === 'horizontal' &&
        (ev.clientY < pageRect.top || ev.clientY > pageRect.bottom));

    if (isOutside) {
      this.store.update(() => {
        const p = this.store.getCurrentPage();
        if (!p || !p.guides) return;
        if (orientation === 'vertical') {
          p.guides.vertical.splice(idx, 1);
        } else {
          p.guides.horizontal.splice(idx, 1);
        }
      });
    } else {
      this.store.update(() => {
        const p = this.store.getCurrentPage();
        if (!p || !p.guides) return;
        if (orientation === 'vertical') {
          p.guides.vertical[idx] = currentPos;
        } else {
          p.guides.horizontal[idx] = currentPos;
        }
      });
    }
  };

  window.addEventListener('mousemove', onMove);
  window.addEventListener('mouseup', onUp);
},
  render(state) {
    this.applyPageSize();
    this.updateMargins();
    this._renderPageThumbnails();

    const page = this.store.getCurrentPage();
    const cases = page ? page.cases : [];
    const existing = new Map();
    this.svgLayer.querySelectorAll('.planche-case-g').forEach(g => existing.set(g.dataset.caseId, g));

    existing.forEach((g, id) => {
      if (!cases.find(c => c.id === id)) g.remove();
    });

    const module = this;

        // Tri des cases par zIndex croissant :
    // zIndex 1 = case la plus basse (dessinée en premier = en dessous)
    // zIndex élevé = case au-dessus
    const sortedCases = [...cases].sort((a, b) => {
      const az = (typeof a.zIndex === 'number') ? a.zIndex : 0;
      const bz = (typeof b.zIndex === 'number') ? b.zIndex : 0;
      if (az !== bz) return az - bz;
      return cases.indexOf(a) - cases.indexOf(b);
    });

       sortedCases.forEach((c, idxInSorted) => {
      let g = existing.get(c.id);
      if (!g) {
        g = document.createElementNS(SVG_NS, 'g');
        g.setAttribute('class', 'planche-case-g');
        g.dataset.caseId = c.id;

        const path = document.createElementNS(SVG_NS, 'path');
        path.setAttribute('class', 'planche-case-path');
        g.appendChild(path);

        const path2 = document.createElementNS(SVG_NS, 'path');
        path2.setAttribute('class', 'planche-case-path-2');
        path2.setAttribute('fill', 'none');
        path2.style.display = 'none';
        g.appendChild(path2);

        const contentG = document.createElementNS(SVG_NS, 'g');
        contentG.setAttribute('class', 'planche-case-content-wrap');
        g.appendChild(contentG);

        const hit = document.createElementNS(SVG_NS, 'path');
        hit.setAttribute('class', 'planche-case-hit');
        hit.addEventListener('mousedown', (e) => {
          module.onCaseMouseDown(e, c.id);
        });
        g.appendChild(hit);
      }

      // Append systématique pour que l'ordre du DOM = ordre de tri par zIndex.
      // (appendChild déplace l'élément s'il existe déjà.)
      this.svgLayer.appendChild(g);

      g.setAttribute('transform', `translate(${c.x} ${c.y})`);

      const path = g.querySelector('.planche-case-path');
      path.setAttribute('d', this.buildPathD(c));
      this.applyStrokeToPath(path, c.stroke, this.zoom);

      const path2 = g.querySelector('.planche-case-path-2');
      if (c.stroke?.style === 'double') {
        const w = (typeof c.stroke.width === 'number' && c.stroke.width >= 0) ? c.stroke.width : 1;
        path2.style.display = '';
        path2.setAttribute('d', this.buildPathD(c));
        path2.setAttribute('fill', 'none');
        path2.setAttribute('stroke', '#ffffff');
        path2.setAttribute('stroke-width', w * 0.8);
        path2.setAttribute('opacity', '1');
        path2.removeAttribute('transform');
      } else {
        path2.style.display = 'none';
      }

      const hit = g.querySelector('.planche-case-hit');
      hit.setAttribute('d', this.buildPathD(c));

      const contentWrap = g.querySelector('.planche-case-content-wrap');
      if (contentWrap) {
        while (contentWrap.firstChild) contentWrap.removeChild(contentWrap.firstChild);

        const clipId = 'planche-clip-' + c.id;
        let clipEl = this.svgLayer.querySelector(`#${clipId}`);
        if (!clipEl) {
          const defs = this.svgLayer.querySelector('defs') ||
                       (() => {
                         const d = document.createElementNS(SVG_NS, 'defs');
                         this.svgLayer.insertBefore(d, this.svgLayer.firstChild);
                         return d;
                       })();
          const cp = document.createElementNS(SVG_NS, 'clipPath');
          cp.setAttribute('id', clipId);
          cp.setAttribute('clipPathUnits', 'userSpaceOnUse');
          const shp = document.createElementNS(SVG_NS, 'path');
          shp.setAttribute('class', 'planche-clip-shape');
          cp.appendChild(shp);
          defs.appendChild(cp);
          clipEl = shp;
        }
        const clipShape = this.svgLayer.querySelector(`#${clipId} path`);
        if (clipShape) clipShape.setAttribute('d', this.buildPathD(c));

        const content = this.buildCaseContent(c, clipId);
        contentWrap.appendChild(content);
      }

      g.style.zIndex = c.zIndex;

      // --- Cacher la case si demandé (bouton œil) ---
      if (c.hidden) {
        g.style.display = 'none';
      } else {
        g.style.display = '';
      }

      // (Badge numéro d'empilement retiré d'ici : il est maintenant
      //  rendu par _renderCaseNumbersLayer(), appelée en fin de render()
      //  pour être dessiné PAR-DESSUS les poignées de sélection.)
    });

    this._renderPageTextsLayer();
    this._renderGuidesLayer();
    this.refreshSelectionUI();
    this.drawRulers();
    this._updateLockAllBtnState();

    // Ouverture auto de la modale de mise en page :
    // - détecté au changement de page courante
    // - uniquement si la page est vide
    // - une seule fois par page (mémorisé dans _layoutsPromptedPages)
    //   pour ne pas enquiquiner l'utilisateur qui a déjà fermé la modale
    // NOTE : on ne fait PLUS d'auto-ouverture de la modale templates ici.
    // L'ouverture est désormais pilotée explicitement :
    //   - par le bouton ⊞ manuel de la barre d'outils
    //   - par app.js (startNewStory) après la séquence d'import d'images
    // Ça évite tout clignotement (modal qui s'ouvre puis se fait retirer
    // par un render ou un cleanup concurrent).
    if (page && this._lastRenderedPageId !== page.id) {
      this._lastRenderedPageId = page.id;
      // Nouvelle page → on repart sur un historique vierge
      // (l'état initial devient le premier point d'annulation possible).
      this._resetHistoryForCurrentPage();
    }
    // Met à jour l'état visuel des boutons undo/redo (désactivés si vides).
    this._updateUndoRedoButtons();

    // Pulse du tiroir "Outils de dessin" quand la page est vide.
    this._updateDrawingToolsPulse(page);
  },

  // ----------------------------------------------------------
  // Fait pulser le tiroir "Outils de dessin" quand la page
  // est vide (aucune case, aucun texte libre). Attire l'œil
  // vers l'action principale : commencer à dessiner.
  // ----------------------------------------------------------
  _updateDrawingToolsPulse(page) {
    const drawer = this.container.querySelector('.planche-drawer[data-drawer-id="drawing-tools"]');
    if (!drawer) return;
    const isEmpty = !page ||
      ((page.cases || []).length === 0 && (page.texts || []).length === 0);
    drawer.classList.toggle('page-empty-pulse', isEmpty);
  },

  // ----------------------------------------------------------
  // Affiche le numéro de chaque case (dans la pile) centré sur
  // la poignée nord, quand le tiroir "Pile de cases" est ouvert.
  //
  // Appelée en fin de render(), APRÈS refreshSelectionUI() : le
  // chiffre est donc dessiné au-dessus de la poignée nord. Quand
  // la case est sélectionnée, la poignée (carré blanc + bordure
  // bleue) et le badge (cercle blanc + chiffre) se superposent
  // exactement → visuellement, le chiffre est "dans" la poignée.
  // ----------------------------------------------------------
  _renderCaseNumbersLayer() {
    // Nettoie l'ancien calque
    this.svgLayer.querySelectorAll('.planche-case-numbers-layer').forEach(el => el.remove());

    // Rien à afficher si le tiroir "Pile de cases" est fermé
    if (!this._drawers['stack']) return;

    // On n'affiche le numéro que pour la case SÉLECTIONNÉE, dans
    // sa poignée nord. Les autres cases n'ont pas de poignée
    // visible, donc pas de numéro (le chiffre "flotterait" dans
    // le vide, sans référence).
    if (!this.selectedCaseId) return;
    const c = this.store.getCase(this.selectedCaseId);
    if (!c || c.hidden) return;

    // Calcul du numéro d'empilement : la case du dessus = n°1.
    // On trie comme dans le render : zIndex croissant.
    const page = this.store.getCurrentPage();
    if (!page) return;
    const cases = page.cases || [];
    const sorted = [...cases].sort((a, b) => {
      const az = (typeof a.zIndex === 'number') ? a.zIndex : 0;
      const bz = (typeof b.zIndex === 'number') ? b.zIndex : 0;
      if (az !== bz) return az - bz;
      return cases.indexOf(a) - cases.indexOf(b);
    });
    const idx = sorted.findIndex(cc => cc.id === c.id);
    if (idx === -1) return;
    const numCase = sorted.length - idx;

    const zoom = this.zoom || 1;

    const layer = document.createElementNS(SVG_NS, 'g');
    layer.setAttribute('class', 'planche-case-numbers-layer');
    layer.style.pointerEvents = 'none';

    const g = document.createElementNS(SVG_NS, 'g');
    g.setAttribute('class', 'planche-case-number-badge');
    // Position = centre de la poignée nord, en coordonnées absolues
    // du svgLayer (pas de transform parent). La poignée nord étant
    // un carré blanc bordé de bleu de 14/zoom de côté, centré sur
    // ce même point, le chiffre se retrouve pile au milieu.
    g.setAttribute('transform', `translate(${c.x + c.w / 2} ${c.y})`);

    // Chiffre seul, sans cercle.
    const text = document.createElementNS(SVG_NS, 'text');
    text.setAttribute('x', 0);
    text.setAttribute('y', 0);
    text.setAttribute('text-anchor', 'middle');
    text.setAttribute('dominant-baseline', 'central');
    text.setAttribute('font-family', 'system-ui, sans-serif');
    text.setAttribute('font-size', (9 / zoom) + 'px');
    text.setAttribute('font-weight', '700');
    text.setAttribute('fill', '#1e1e2e');
    text.textContent = String(numCase);
    g.appendChild(text);

    layer.appendChild(g);
    this.svgLayer.appendChild(layer);
  },

  // ----------------------------------------------------------
  // Met à jour la position du numéro quand la case sélectionnée
  // se déplace (drag, flèches). Appelée à chaque frame de drag
  // pour éviter le "retard" du badge.
  //
  // Pas de render complet : on déplace juste le transform du <g>
  // du badge, ce qui est instantané.
  // ----------------------------------------------------------
  _updateCaseNumberPosition() {
    if (!this.selectedCaseId) return;
    const c = this.store.getCase(this.selectedCaseId);
    if (!c) return;
    const layer = this.svgLayer.querySelector('.planche-case-numbers-layer');
    if (!layer) return;
    const g = layer.querySelector('.planche-case-number-badge');
    if (!g) return;
    g.setAttribute('transform', `translate(${c.x + c.w / 2} ${c.y})`);

    // Ré-append le layer du badge à la fin du svgLayer.
    //
    // Pourquoi : pendant le drag, refreshSelectionUI() est appelée
    // à chaque frame. Elle supprime puis RECRÉE .planche-handles-group,
    // et l'append à la fin du svgLayer. Résultat : la poignée nord
    // (carré blanc) se retrouve AU-DESSUS du badge (chiffre noir),
    // qui devient invisible. En ré-appendant notre layer ici, on
    // garantit que le badge reste au-dessus de tout, à chaque frame.
    //
    // (appendChild déplace l'élément s'il existe déjà — ce n'est pas
    // un doublon, c'est un "remonter en fin de pile".)
    this.svgLayer.appendChild(layer);
  },

  // ----------------------------------------------------------
  // Dessine les textes libres au niveau page (au-dessus des cases).
  // ----------------------------------------------------------


  // ============================================================
  // Historique undo/redo (snapshots de la page courante)
  // ============================================================

  // Capture un snapshot JSON de la page courante (données modifiables
  // uniquement : pas d'assets, pas de blobs, juste des références).
  _capturePageState() {
    const page = this.store.getCurrentPage();
    if (!page) return null;
    return JSON.parse(JSON.stringify({
      id: page.id,
      cases: page.cases || [],
      texts: page.texts || [],
      guides: page.guides || { vertical: [], horizontal: [] },
      margins: page.margins || { top: 1, right: 1, bottom: 1, left: 1 },
      format: page.format,
      orientation: page.orientation,
      widthCm: page.widthCm,
      heightCm: page.heightCm,
      resolution: page.resolution,
      marginStrokeWidth: page.marginStrokeWidth
    }));
  },

  // Push immédiat de l'état courant (avec dédoublonnage).
  // Le dernier élément de _history représente TOUJOURS l'état actuel.
  _pushHistory() {
    const state = this._capturePageState();
    if (!state) return;
    const json = JSON.stringify(state);
    if (this._history.length > 0) {
      const last = this._history[this._history.length - 1];
      if (last.json === json) return; // rien n'a changé
    }
    this._history.push({ json, state });
    if (this._history.length > this._historyLimit) {
      this._history.shift(); // jette l'état le plus ancien
    }
    this._historyRedo = [];
    this._updateUndoRedoButtons();
  },

  // Push différé (debounce 400 ms) : regroupe les modifications
  // en rafale (drag, resize, sliders) en UN SEUL point d'annulation.
  // Ne s'active que si l'utilisateur est dans l'onglet Planche.
  _scheduleHistoryPush() {
    if (this._historyPushing) return;
    const plancheTab = document.querySelector('.tab-btn[data-space="planche"]');
    if (!plancheTab || !plancheTab.classList.contains('active')) return;
    if (this._historyDebounce) clearTimeout(this._historyDebounce);
    this._historyDebounce = setTimeout(() => {
      this._historyDebounce = null;
      this._pushHistory();
    }, 400);
  },

  // Force le push en attente (utilisé avant undo/redo pour ne pas
  // perdre la dernière modification si elle n'a pas encore été pushée).
  _flushHistoryPush() {
    if (this._historyDebounce) {
      clearTimeout(this._historyDebounce);
      this._historyDebounce = null;
      this._pushHistory();
    }
  },

  // Réinitialise l'historique (appelé au changement de page).
  _resetHistoryForCurrentPage() {
    this._history = [];
    this._historyRedo = [];
    if (this._historyDebounce) {
      clearTimeout(this._historyDebounce);
      this._historyDebounce = null;
    }
    const initial = this._capturePageState();
    if (initial) {
      this._history.push({ json: JSON.stringify(initial), state: initial });
    }
    this._updateUndoRedoButtons();
  },

  // Annule la dernière opération.
  undo() {
    this._flushHistoryPush();
    if (this._history.length < 2) return; // rien à annuler
    const current = this._history.pop();
    this._historyRedo.push(current);
    const previous = this._history[this._history.length - 1];
    this._restoreSnapshot(previous.state);
    this._updateUndoRedoButtons();
  },

  // Rétablit l'opération annulée.
  redo() {
    this._flushHistoryPush();
    if (this._historyRedo.length === 0) return;
    const next = this._historyRedo.pop();
    this._history.push(next);
    this._restoreSnapshot(next.state);
    this._updateUndoRedoButtons();
  },

  // Restaure un snapshot dans la page courante.
  _restoreSnapshot(snapshot) {
    this._historyPushing = true; // bloque _scheduleHistoryPush pendant le restore
    try {
      this.store.update(() => {
        const page = this.store.getCurrentPage();
        if (!page) return;
        page.cases = JSON.parse(JSON.stringify(snapshot.cases || []));
        page.texts = JSON.parse(JSON.stringify(snapshot.texts || []));
        page.guides = JSON.parse(JSON.stringify(snapshot.guides || { vertical: [], horizontal: [] }));
        page.margins = JSON.parse(JSON.stringify(snapshot.margins || { top: 1, right: 1, bottom: 1, left: 1 }));
        page.format = snapshot.format;
        page.orientation = snapshot.orientation;
        page.widthCm = snapshot.widthCm;
        page.heightCm = snapshot.heightCm;
        page.resolution = snapshot.resolution;
        page.marginStrokeWidth = snapshot.marginStrokeWidth;
      });
    } finally {
      this._historyPushing = false;
    }
    // Reset sélection : les IDs ont pu changer après restauration.
    this.selectedCaseId = null;
    this.selectedPageTextId = null;
    this.sculptMode = false;
    this._multiSelection.clear();
    this._multiSelectMode = false;
    this._contentResizeMode = false;
    this._updateDeleteBtnState();
    this._updateSculptBtnState();
    this._updateMultiSelectBtnState();
  },

  // Met à jour l'état activé/désactivé des boutons undo/redo.
  _updateUndoRedoButtons() {
    const undoBtn = this.container.querySelector('button[data-action="undo"]');
    const redoBtn = this.container.querySelector('button[data-action="redo"]');
    if (undoBtn) undoBtn.disabled = this._history.length < 2;
    if (redoBtn) redoBtn.disabled = this._historyRedo.length === 0;
  },

  destroy() {
    window.removeEventListener('keydown', this._keyHandler);
    window.removeEventListener('resize', this._resizeHandler);
    this.container.innerHTML = '';
  }
};

export default PlancheModule;