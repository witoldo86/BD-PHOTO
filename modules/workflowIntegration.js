// ============================================================
// workflowIntegration.js — Fluidité entre Planche, Comp, Retouche et Album
//
// Corrige ou améliore, sans modifier comp.js, planche.js ni retouche.js :
//   1. Comp : ré-ouvrir la MÊME case ne remet plus à zéro la sélection,
//      le calque courant, les calques dépliés (l'historique est déjà conservé).
//   2. Retouche → Comp : le remplacement d'une image crée un point d'annulation
//      dans Comp (Ctrl+Z ramène l'ancienne image, sans défaire autre chose).
//   3. Planche → Retouche : les images d'une case sont chargées dans l'ordre,
//      et l'utilisateur est prévenu si la limite d'onglets est dépassée.
//   4. Fermeture de la page : avertissement s'il reste des retouches non enregistrées.
//   5. Bouton « ← Retour à la case » dans Retouche (reselectionne l'image d'origine).
//   6. Album : pastille sur l'onglet quand une image y est ajoutée ailleurs
//      (l'événement library:import n'avait aucun écouteur).
//
// Désactivation d'urgence : ?workflowV1 dans l'adresse, ou
//   localStorage.setItem('workflow:v1', '1')
// ============================================================
import { eventBus } from '../core/eventBus.js';
import { store } from '../core/store.js';
import CompModule from './comp.js';
import PlancheModule from './planche.js';
import RetoucheModule from './retouche.js';

export const ENABLED = (() => {
  try {
    return !(new URLSearchParams(location.search).has('workflowV1') ||
             localStorage.getItem('workflow:v1') === '1');
  } catch (e) { return true; }
})();

const warn = (what, e) => console.warn('[workflow] ' + what + ' — comportement d\'origine conservé :', e);

// ------------------------------------------------------------
// 1. Comp : même case → on garde le contexte de travail
// ------------------------------------------------------------
function installCompKeepContext() {
  const orig = CompModule.openCase;
  CompModule.openCase = function (caseId) {
    try {
      if (caseId && caseId === this.currentCaseId && this.store.getCase(caseId)) {
        const sel = this.selectedObjectId;
        this.render(this.store.getState());
        let assetId = null;
        if (sel) {
          const found = this._findObject(sel);
          if (found && found.obj && found.obj.type === 'image') assetId = found.obj.assetId;
        }
        this.eventBus.emit('image-selected', { assetId });
        return;
      }
    } catch (e) { warn('openCase', e); }
    return orig.apply(this, arguments);
  };
}

// ------------------------------------------------------------
// 2. Retouche remplace une image dans une case : point d'annulation Comp
// ------------------------------------------------------------
function installUndoPoint() {
  const pushIfCurrent = (caseId) => {
    try {
      if (caseId && caseId === CompModule.currentCaseId) CompModule._pushHistory();
    } catch (e) { warn('point d\'annulation', e); }
  };

  const origSync = RetoucheModule._syncOriginWithAsset;
  RetoucheModule._syncOriginWithAsset = function (newAssetId, tab) {
    const t = tab || this._activeTab;
    if (t) pushIfCurrent(t._originCaseId);
    return origSync.apply(this, arguments);
  };

  const origProp = RetoucheModule._propagateAssetToUsages;
  RetoucheModule._propagateAssetToUsages = function (oldAssetId) {
    try {
      const usages = this.store.getAssetUsage(oldAssetId) || [];
      if (usages.some((u) => u.caseId === CompModule.currentCaseId)) pushIfCurrent(CompModule.currentCaseId);
    } catch (e) { warn('propagation', e); }
    return origProp.apply(this, arguments);
  };
}

// ------------------------------------------------------------
// 3. Planche → Retouche : chargement ordonné + limite d'onglets
// ------------------------------------------------------------
function installRetoucheLoading() {
  let chain = Promise.resolve();
  const origLoad = RetoucheModule.loadAssetById;
  RetoucheModule.loadAssetById = function (...args) {
    const run = () => origLoad.apply(this, args);
    const p = chain.then(run, run);                     // une image après l'autre, dans l'ordre demandé
    chain = p.then(() => {}, () => {});
    return p;
  };

  const origOpen = PlancheModule._openCaseImagesInRetouche;
  PlancheModule._openCaseImagesInRetouche = function (caseId) {
    try {
      const c = this.store.getCase(caseId);
      const n = c ? this._getCaseImages(c).length : 0;
      const free = Math.max(0, (RetoucheModule._maxTabs || 8) - (RetoucheModule._tabs || []).length);
      if (n > free) {
        setTimeout(() => {
          try {
            RetoucheModule.showStatus(
              `Cette case contient ${n} images : seules ${free} peuvent s'ouvrir (maximum ${RetoucheModule._maxTabs} onglets). ` +
              `Fermez des onglets puis rouvrez la case pour les autres.`, 8000);
          } catch (e) {}
        }, 900);
      }
    } catch (e) { warn('limite d\'onglets', e); }
    return origOpen.apply(this, arguments);
  };
}

// ------------------------------------------------------------
// 4. Fermeture de la page avec des retouches non enregistrées
// ------------------------------------------------------------
function installUnloadGuard() {
  window.addEventListener('beforeunload', (e) => {
    try {
      const dirty = (RetoucheModule._tabs || []).some((t) => (t._history && t._history.length) || t._dirty);
      if (dirty) {
        e.preventDefault();
        e.returnValue = '';
        return '';
      }
    } catch (err) {}
  });
}

// ------------------------------------------------------------
// 5. « ← Retour à la case »
// ------------------------------------------------------------
function injectCss() {
  if (document.getElementById('wf-css')) return;
  const st = document.createElement('style');
  st.id = 'wf-css';
  st.textContent = `
  .wf-back{position:fixed;left:18px;bottom:18px;z-index:60;display:none;align-items:center;gap:6px;
    padding:8px 14px;border-radius:999px;border:1px solid rgba(0,0,0,.15);background:#fff;color:#1e1e2e;
    font:600 13px system-ui,sans-serif;box-shadow:0 4px 14px rgba(0,0,0,.18);cursor:pointer}
  .wf-back:hover{background:#f3f4f6}
  body.space-retouche .wf-back.wf-show{display:inline-flex}
  .tab-btn[data-new]{position:relative}
  .tab-btn[data-new]::after{content:attr(data-new);position:absolute;top:-6px;right:-6px;min-width:18px;height:18px;
    padding:0 4px;border-radius:9px;background:#dc2626;color:#fff;font:700 11px/18px system-ui,sans-serif;text-align:center}`;
  document.head.appendChild(st);
}

function installBackButton() {
  injectCss();
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'wf-back';
  btn.textContent = '← Retour à la case';
  btn.title = 'Revenir à la case d\'où vient cette image';
  document.body.appendChild(btn);

  const origin = () => {
    const t = RetoucheModule._activeTab;
    if (!t || !t._originCaseId) return null;
    return store.getCase(t._originCaseId) ? t : null;       // la case doit être sur la page courante
  };
  const refresh = () => {
    try { btn.classList.toggle('wf-show', !!origin()); } catch (e) { btn.classList.remove('wf-show'); }
  };

  btn.addEventListener('click', () => {
    const t = origin();
    if (!t) return;
    const objectId = t._originObjectId;
    const off = eventBus.on('space:changed', ({ space }) => {
      if (space !== 'comp') return;
      off();
      requestAnimationFrame(() => {                         // retrouve l'image qu'on retouchait
        try {
          const found = objectId ? CompModule._findObject(objectId) : null;
          if (found && found.obj) {
            CompModule.selectedObjectId = objectId;
            CompModule.render(store.getState());
            eventBus.emit('image-selected', { assetId: found.obj.type === 'image' ? found.obj.assetId : null });
          }
        } catch (e) { warn('sélection de l\'objet d\'origine', e); }
      });
    });
    eventBus.emit('comp:open-request', { caseId: t._originCaseId });
  });

  eventBus.on('space:changed', refresh);
  store.subscribe(refresh);
  setInterval(() => { if (document.body.classList.contains('space-retouche')) refresh(); }, 500);
}

// ------------------------------------------------------------
// 6. Pastille « nouvelles images » sur l'onglet Album
// ------------------------------------------------------------
function installAlbumBadge() {
  injectCss();
  const tab = () => document.querySelector('.tab-btn[data-space="bibliotheque"]');
  eventBus.on('library:import', ({ count } = {}) => {
    try {
      if (document.body.classList.contains('space-bibliotheque')) return;   // déjà visible
      const t = tab();
      if (!t) return;
      t.dataset.new = String((parseInt(t.dataset.new, 10) || 0) + (count || 1));
    } catch (e) {}
  });
  eventBus.on('space:changed', ({ space }) => {
    if (space !== 'bibliotheque') return;
    const t = tab();
    if (t) delete t.dataset.new;
  });
}

// ------------------------------------------------------------
if (ENABLED) {
  const steps = [
    ['Comp', installCompKeepContext], ['annulation', installUndoPoint],
    ['chargement Retouche', installRetoucheLoading], ['fermeture', installUnloadGuard],
    ['retour à la case', installBackButton], ['pastille Album', installAlbumBadge]
  ];
  for (const [name, fn] of steps) {
    try { fn(); } catch (e) { console.warn('[workflow] « ' + name + ' » non installé :', e); }
  }
  console.info('[workflow] correctifs de navigation activés');
} else {
  console.info('[workflow] désactivé (?workflowV1 ou workflow:v1)');
}
