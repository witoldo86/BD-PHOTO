import { store } from './store.js';
import { eventBus } from './eventBus.js';
import { Persistence } from './persistence.js';
import { EMANATAS } from './emanatas.js';

import PlancheModule from '../modules/planche.js';
import CompModule from '../modules/comp.js';
import BibliothequeModule from '../modules/bibliotheque.js';
import RetoucheModule from '../modules/retouche.js';

// ============================================================
// Prévisualisation des projets (modale "Projets en cours")
// Cache mémoire : projectId → chaîne SVG. Évite de recharger
// les assets à chaque ouverture de la miniature dans la session.
// ============================================================
const _projectPreviewCache = new Map();

// Échappement XML (différent de escapeHtml qui cible HTML).
// Les SVG sont du XML strict : < > & " ' doivent être échappés
// même dans les attributs.
function escapeXml(s) {
  return String(s).replace(/[<>&"']/g, ch => ({
    '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;'
  }[ch]));
}

// Rend une forme de case (rect / ellipse / polygon) en SVG.
function _buildCaseShape(c) {
  const strokeColor = c.stroke?.color || '#1e1e2e';
  const strokeWidth = c.stroke?.width ?? 2;
  const shouldStroke = c.stroke?.style !== 'none' && strokeWidth > 0;

  if (c.shape?.type === 'ellipse') {
    return `<ellipse cx="${c.w / 2}" cy="${c.h / 2}" rx="${c.w / 2}" ry="${c.h / 2}" fill="none"${shouldStroke ? ` stroke="${escapeXml(strokeColor)}" stroke-width="${strokeWidth}"` : ''}/>`;
  }
  if (c.shape?.type === 'polygon' && c.shape.points?.length >= 3) {
    const pts = c.shape.points.map(p => `${p.x},${p.y}`).join(' ');
    return `<polygon points="${pts}" fill="none"${shouldStroke ? ` stroke="${escapeXml(strokeColor)}" stroke-width="${strokeWidth}"` : ''}/>`;
  }
  return `<rect x="0" y="0" width="${c.w}" height="${c.h}" fill="none"${shouldStroke ? ` stroke="${escapeXml(strokeColor)}" stroke-width="${strokeWidth}"` : ''}/>`;
}

// Rend un objet (image, texte, bulle, émanata, trait, shape) en SVG.
function _buildObjectForPreview(obj, assetsMap) {
  if (obj.type === 'image') {
    const asset = assetsMap[obj.assetId];
    if (!asset) return '';
    return `<image x="${obj.x}" y="${obj.y}" width="${obj.w}" height="${obj.h}" href="${asset.dataURL}" preserveAspectRatio="${obj.stretched ? 'none' : 'xMidYMid meet'}" opacity="${obj.opacity ?? 1}"/>`;
  }

  if (obj.type === 'text') {
    const txt = (obj.text || '').trim();
    if (!txt) return '';
    const cx = obj.x + obj.w / 2;
    const cy = obj.y + obj.h / 2;
    const fs = obj.textStyle?.fontSize || 24;
    const color = obj.textStyle?.color || '#1e1e2e';
    return `<text x="${cx}" y="${cy}" font-family="system-ui,sans-serif" font-size="${fs}" fill="${escapeXml(color)}" text-anchor="middle" dominant-baseline="middle" opacity="${obj.opacity ?? 1}">${escapeXml(txt.slice(0, 80))}</text>`;
  }

  if (obj.type === 'bubble') {
    const fill = obj.fillTransparent ? 'none' : (obj.fillColor || '#ffffff');
    return `<ellipse cx="${obj.x + obj.w / 2}" cy="${obj.y + obj.h / 2}" rx="${obj.w / 2}" ry="${obj.h / 2}" fill="${escapeXml(fill)}" stroke="#1e1e2e" stroke-width="1"/>`;
  }

  if (obj.type === 'emanata') {
    const def = EMANATAS.find(e => e.id === obj.emanataId);
    if (!def) return '';
    const vb = def.viewBox.split(/\s+/).map(Number);
    const vbW = vb[2] || 100;
    const vbH = vb[3] || 100;
    const sx = obj.w / vbW;
    const sy = obj.h / vbH;
    const fill = obj.fillColor || def.defaultFill || '#87d6cd';
    return `<g transform="translate(${obj.x} ${obj.y}) scale(${sx} ${sy})" opacity="${obj.opacity ?? 1}"><path d="${escapeXml(def.inner)}" fill="${escapeXml(fill)}"/></g>`;
  }

  if (obj.type === 'stroke' && obj.points?.length >= 2) {
    const d = obj.points.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x},${p.y}`).join(' ');
    return `<path d="${d}" fill="none" stroke="${escapeXml(obj.color || '#1e1e2e')}" stroke-width="${obj.width || 3}" stroke-linecap="round" stroke-linejoin="round"/>`;
  }

  if (obj.type === 'shape') {
    const x1 = Math.min(obj.x1, obj.x2);
    const y1 = Math.min(obj.y1, obj.y2);
    const w = Math.abs(obj.x2 - obj.x1);
    const h = Math.abs(obj.y2 - obj.y1);
    const fill = (obj.fill && obj.fill !== 'none') ? escapeXml(obj.fill) : 'none';
    return `<rect x="${x1}" y="${y1}" width="${w}" height="${h}" fill="${fill}" stroke="${escapeXml(obj.color || '#1e1e2e')}" stroke-width="${obj.width || 3}" rx="${obj.radius || 0}"/>`;
  }

  return '';
}

// Construit le SVG complet de la page 1 d'un projet (rendu simplifié).
function buildProjectThumbnailSvg(projectData, assetsMap) {
  const page = projectData?.pages?.[0];
  if (!page) return null;

  const res = page.resolution || 200;
  const pageW = Math.round((page.widthCm * res) / 2.54);
  const pageH = Math.round((page.heightCm * res) / 2.54);

  const parts = [];
  parts.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${pageW} ${pageH}" preserveAspectRatio="xMidYMid meet">`);
  parts.push(`<rect x="0" y="0" width="${pageW}" height="${pageH}" fill="#ffffff" stroke="#dcdce0" stroke-width="1"/>`);

  // Cases triées par zIndex comme dans le rendu normal
  const cases = [...(page.cases || [])].sort((a, b) => {
    const az = typeof a.zIndex === 'number' ? a.zIndex : 0;
    const bz = typeof b.zIndex === 'number' ? b.zIndex : 0;
    return az - bz;
  });

  for (const c of cases) {
    if (c.hidden) continue;
    parts.push(`<g transform="translate(${c.x} ${c.y})">`);
    parts.push(_buildCaseShape(c));

    // Layers triés par order
    const layers = [...(c.layers || [])].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    for (const layer of layers) {
      if (layer.visible === false) continue;
      for (const obj of (layer.objects || [])) {
        if (obj.visible === false) continue;
        parts.push(_buildObjectForPreview(obj, assetsMap));
      }
    }
    parts.push('</g>');
  }

  // Textes libres de page
  for (const t of (page.texts || [])) {
    const txt = (t.text || '').trim();
    if (!txt) continue;
    const cx = t.x + t.w / 2;
    const cy = t.y + t.h / 2;
    const fs = t.textStyle?.fontSize || 24;
    const color = t.textStyle?.color || '#1e1e2e';
    parts.push(`<text x="${cx}" y="${cy}" font-family="system-ui,sans-serif" font-size="${fs}" fill="${escapeXml(color)}" text-anchor="middle" dominant-baseline="middle">${escapeXml(txt.slice(0, 80))}</text>`);
  }

  parts.push('</svg>');
  return parts.join('');
}

// Charge (ou récupère du cache) le SVG de prévisualisation d'un projet.
async function getOrLoadProjectPreview(projectId) {
  if (_projectPreviewCache.has(projectId)) {
    return _projectPreviewCache.get(projectId);
  }
  const preview = await Persistence.getProjectPreview(projectId);
  if (!preview) return null;
  const svg = buildProjectThumbnailSvg(preview.data, preview.assetsMap);
  if (svg) _projectPreviewCache.set(projectId, svg);
  return svg;
}

const tabButtons = document.querySelectorAll('.tab-btn');
const spaces = {
  planche: document.getElementById('space-planche'),
  comp: document.getElementById('space-comp'),
  bibliotheque: document.getElementById('space-bibliotheque'),
  retouche: document.getElementById('space-retouche')
};


// ----------------------------------------------------------
// Écran d'accueil — animation et choix du mode
// ----------------------------------------------------------

function initWelcomeScreen() {
  const screen = document.getElementById('welcome-screen');
  const title = document.getElementById('welcome-title');
  const buttons = document.getElementById('welcome-buttons');
  if (!screen || !title || !buttons) return;

  // 1) Fait apparaître le titre en fondu (1s)
  setTimeout(() => title.classList.add('visible'), 100);

  // 2) Après 1s, cache le titre et montre les boutons
  setTimeout(() => {
    buttons.hidden = false;
    // Petit délai pour que le display soit pris en compte avant l'opacité
    setTimeout(() => buttons.classList.add('visible'), 50);
  }, 1100);

  // 3) Branche les boutons
  document.getElementById('btn-new-story').addEventListener('click', () => {
    hideWelcomeScreen();
    startNewStory();
  });

  document.getElementById('btn-continue-story').addEventListener('click', () => {
    // Ouvre le sélecteur de fichier JSON
    const input = document.getElementById('input-project-file');
    if (input) {
      // Signale à Persistence que l'import vient de l'écran d'accueil
      Persistence._pendingImportFromWelcome = true;
      input.click();
    }
  });
    document.getElementById('btn-quick-start').addEventListener('click', () => {
    hideWelcomeScreen();
    startQuickStart();
  });
}

function hideWelcomeScreen() {
  const screen = document.getElementById('welcome-screen');
  if (screen) screen.classList.add('hidden');
}

// ----------------------------------------------------------
// Mode "Nouvelle histoire" : crée un projet vide et démarre
// ----------------------------------------------------------
async function startNewStory() {
  try {
    // Empêche l'auto-ouverture de la modale des templates pendant
    // la création du projet. On la déclenchera manuellement après
    // la proposition d'import d'images.
    window.__suppressLayoutsModal = true;

    // Crée un nouveau projet vide via Persistence
    await Persistence.createProject('Nouvelle histoire');
    // Met à jour l'indicateur de projet
    if (window.__refreshProjectIndicator) {
      await window.__refreshProjectIndicator();
    }

    // Vérifie si la bibliothèque est vide
    const state = store.getState();
    const hasAssets = (state.assets || []).length > 0;

    if (!hasAssets) {
      const wantsImport = await showImportImagesDialog();
      if (wantsImport) {
        await openFilePickerForLibrary();
      }
    }

    // Lève le flag avant d'ouvrir la modale des templates
    window.__suppressLayoutsModal = false;

    // Petit délai pour laisser le DOM se poser, puis ouvre les templates
    setTimeout(() => {
      PlancheModule._openLayoutsModal();
    }, 100);

    console.log('[app] nouvelle histoire démarrée');
  } catch (err) {
    console.error('[app] erreur démarrage nouvelle histoire', err);
    window.__suppressLayoutsModal = false;
    alert('Impossible de créer la nouvelle histoire : ' + err.message);
  }
}
// ----------------------------------------------------------
// Mode "Je sais. Allons-y !" : crée un projet vierge, va sur Planche,
// sans proposer d'import d'images ni ouvrir la modale templates.
// ----------------------------------------------------------
async function startQuickStart() {
  try {
    // Bloque l'auto-ouverture de la modale templates, au cas où
    // un render asynchrone tenterait de l'ouvrir
    window.__suppressLayoutsModal = true;

    // Crée le projet vierge
    await Persistence.createProject('Nouvelle histoire');
    if (window.__refreshProjectIndicator) {
      await window.__refreshProjectIndicator();
    }

    // Reste sur Planche (c'est l'onglet actif par défaut)
    // On s'assure juste que le flag est bien levé
    setTimeout(() => {
      window.__suppressLayoutsModal = false;
    }, 100);

    console.log('[app] démarrage rapide : projet vierge prêt');
  } catch (err) {
    console.error('[app] erreur démarrage rapide', err);
    window.__suppressLayoutsModal = false;
    alert('Impossible de créer le projet : ' + err.message);
  }
}
// ----------------------------------------------------------
// Modale : propose d'importer des images au démarrage
// d'un nouveau projet, si la bibliothèque est vide.
// Renvoie true si l'utilisateur clique "Oui, importer".
// ----------------------------------------------------------
function showImportImagesDialog() {
  return new Promise((resolve) => {
    const backdrop = document.createElement('div');
    backdrop.className = 'app-confirm-backdrop';
    backdrop.innerHTML = `
      <div class="app-confirm-box" style="max-width:460px;">
        <h3 style="margin:0 0 12px 0;">📚 Votre album est vide</h3>
        <p style="font-size:14px;line-height:1.6;margin:0 0 18px 0;">
          Pour commencer, voulez-vous
          <span style="display:inline-block;font-size:17px;font-weight:800;letter-spacing:0.5px;color:#1e1e2e;text-transform:uppercase;">
            IMPORTER DES IMAGES&nbsp;?
          </span><br>
          <span style="font-size:12px;color:#6b6b7a;">
            Elles seront ajoutées à l'Album et pourront être utilisées dans vos cases.
          </span>
        </p>
        <div class="app-confirm-actions">
          <button class="app-confirm-cancel" data-action="later">On verra plus tard</button>
          <button class="app-confirm-ok" data-action="import">Oui, importer</button>
        </div>
      </div>
    `;

    const close = (result) => {
      closeModalAnimated(backdrop, () => {
        backdrop.remove();
        resolve(result);
      });
    };

    backdrop.querySelector('[data-action="later"]').addEventListener('click', () => close(false));
    backdrop.querySelector('[data-action="import"]').addEventListener('click', () => close(true));
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) close(false);
    });

    document.body.appendChild(backdrop);
  });
}

// ----------------------------------------------------------
// Ouvre un file picker natif, importe les images choisies
// dans la Bibliothèque. Renvoie une promesse qui se résout
// à la fin de l'import (ou de l'annulation).
// ----------------------------------------------------------
function openFilePickerForLibrary() {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/*';
    input.multiple = true;
    input.style.display = 'none';

    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      input.remove();
      resolve();
    };

    input.addEventListener('change', async () => {
      const files = Array.from(input.files || []);
      if (files.length > 0) {
        try {
          // Réutilise la méthode existante du module Bibliothèque
          await BibliothequeModule.importFiles(files);
        } catch (err) {
          console.error('[app] erreur import images', err);
        }
      }
      finish();
    });

    // L'événement "cancel" est supporté par les navigateurs modernes
    // (Chrome 113+, Firefox 91+, Safari 16.4+)
    input.addEventListener('cancel', finish);

    document.body.appendChild(input);
    input.click();
  });
}

// Applique la classe d'espace sur <body>.
// Toutes les variables --accent-* sont alors automatiquement
// re-définies par les règles CSS de global.css :
//   body.space-case         → bleu ardoise
//   body.space-bibliotheque → vert
//   body.space-retouche     → rose
//   (pas de classe spécifique pour Planche : le :root porte
//    déjà les valeurs par défaut.)
function applySpaceClass(name) {
  // Retire toutes les classes d'espace pour ne pas les empiler.
  // Les noms suivent les data-space des onglets : planche, comp,
  // bibliotheque, retouche.
  document.body.classList.remove(
    'space-planche', 'space-comp', 'space-bibliotheque', 'space-retouche'
  );
  document.body.classList.add('space-' + name);
}


// Une seule bascule à la fois par destination : si plusieurs demandes arrivent
// pendant qu'une bascule vers le même espace est en cours (clic + événements),
// elles partagent la même bascule au lieu d'en lancer plusieurs.
let _pendingSwitch = null;

async function switchToSpace(name) {
  if (!spaces[name]) return;
  if (_pendingSwitch && _pendingSwitch.name === name) return _pendingSwitch.promise;
  const promise = _doSwitchToSpace(name).finally(() => {
    if (_pendingSwitch && _pendingSwitch.promise === promise) _pendingSwitch = null;
  });
  _pendingSwitch = { name, promise };
  return promise;
}

async function _doSwitchToSpace(name) {
  // Avant de basculer, on demande aux modules concernés s'ils ont
  // une action bloquante à effectuer (ex : auto-save de Retouche).
  // Tant que le await n'est pas résolu, l'UI reste sur l'espace
  // d'origine — les modales éventuelles s'affichent donc par-dessus
  // le bon espace. Un handler peut retourner { cancel: true } pour
  // annuler la bascule.
  const currentSpace = store.getState().ui.activeSpace;
  if (currentSpace && currentSpace !== name) {
    const result = await eventBus.emitAsync('space:will-change', {
      from: currentSpace,
      to: name
    });
    if (result && result.cancel) return;
  }

  document.querySelectorAll('.space').forEach(s => s.classList.remove('active'));
  tabButtons.forEach(b => b.classList.remove('active'));
  spaces[name].classList.add('active');
  document.querySelector(`.tab-btn[data-space="${name}"]`)?.classList.add('active');
  // L'espace actif est une simple information d'affichage : on la note sans passer
  // par store.update (qui redessinait les 4 modules et déclenchait une sauvegarde).
  store.getState().ui.activeSpace = name;
  applySpaceClass(name);
  eventBus.emit('space:changed', { space: name });
}

tabButtons.forEach(btn => {
  btn.addEventListener('click', () => {
    if (btn.disabled) return;

    // Si on clique sur l'onglet "Case" (data-space="comp") et qu'une case
    // est sélectionnée dans Planche, on ouvre cette case dans Comp.
    if (btn.dataset.space === 'comp') {
      const planche = PlancheModule;
      const selectedCaseId = planche && planche.selectedCaseId;
       if (selectedCaseId) {
        // L'événement déclenche à la fois l'ouverture de la case (Comp) et la bascule (ci-dessous)
        eventBus.emit('comp:open-request', { caseId: selectedCaseId });
        return;
      }
    }

    if (btn.dataset.space === 'retouche') {
      const currentSpace = store.getState().ui.activeSpace;

      // Depuis Comp : si une image est sélectionnée, on l'envoie en Retouche.
      if (currentSpace === 'comp') {
        const selectedObjectId = CompModule.selectedObjectId;
        if (selectedObjectId) {
          const found = CompModule._findObject(selectedObjectId);
          if (found && found.obj && found.obj.type === 'image') {
            CompModule._openImageInRetouche(selectedObjectId);
            return; // L'événement retouche:open-request va basculer l'espace
          }
        }
      }

      // Depuis Planche : si une case est sélectionnée avec des images.
      if (currentSpace === 'planche') {
        const selectedCaseId = PlancheModule.selectedCaseId;
        if (selectedCaseId) {
          PlancheModule._openCaseImagesInRetouche(selectedCaseId);
        }
      }
    }

    switchToSpace(btn.dataset.space);
  });
});

// Au démarrage, l'onglet Case est désactivé (aucune case sélectionnée)
updateCompTabState(false);

function initModules() {
    PlancheModule.init(spaces.planche, store, eventBus);
    CompModule.init(spaces.comp, store, eventBus);
  BibliothequeModule.init(spaces.bibliotheque, store, eventBus);
  RetoucheModule.init(spaces.retouche, store, eventBus);
}

store.subscribe(state => {
    PlancheModule.render(state);
  CompModule.render(state);
  BibliothequeModule.render(state);
  RetoucheModule.render(state);
});

// Active/désactive l'onglet "Case" selon qu'une case est sélectionnée dans Planche
function updateCompTabState(hasSelection) {
  const compBtn = document.querySelector('.tab-btn[data-space="comp"]');
  if (!compBtn) return;
  compBtn.disabled = !hasSelection;
}

eventBus.on('case:selection-changed', ({ caseId }) => {
  updateCompTabState(!!caseId);
});

// Quand une case demande à être ouverte dans Comp :
// 1) on déverrouille l'onglet Comp
// 2) on bascule vers cet espace
eventBus.on('comp:open-request', ({ caseId }) => {
  // On déverrouille l'onglet Case et on bascule directement (sans simuler un clic sur
  // l'onglet, qui relançait l'ouverture de la case une seconde fois).
  const compBtn = document.querySelector('.tab-btn[data-space="comp"]');
  if (compBtn) compBtn.disabled = false;
  if (store.getState().ui.activeSpace !== 'comp') switchToSpace('comp');
  eventBus.emit('case:open', { caseId });
});

// Quand un module demande à ouvrir une image dans Retouche :
// on bascule sur l'onglet Retouche. Le module Retouche écoute
// l'événement pour charger l'image.
eventBus.on('retouche:open-request', () => {
  // Utiliser switchToSpace directement évite une récursion infinie
  // si l'événement est émis depuis le clic sur l'onglet lui-même.
  switchToSpace('retouche');
});

// Alternative générique : si un module veut juste déverrouiller l'onglet Comp
eventBus.on('case:open', () => {
  const compBtn = document.querySelector('.tab-btn[data-space="comp"]');
  if (compBtn) compBtn.disabled = false;
});

initModules();

// Initialise la persistance et charge la sauvegarde éventuelle
Persistence.init(store);

// Applique la classe d'espace dès le démarrage, en se basant sur
// l'état courant du store (par défaut 'planche').
applySpaceClass(store.getState().ui.activeSpace || 'planche');

// ----------------------------------------------------------
// Gestion des projets — partie visible (Bloc 3a)
// ----------------------------------------------------------


// Bouton "Charger une histoire" — demande confirmation avant d'ouvrir le fichier
document.getElementById('btn-save-import').addEventListener('click', async (e) => {
  e.preventDefault();

  const confirmed = await showConfirmDialog({
    title: 'Charger une histoire ?',
    message: 'Charger cette histoire va remplacer le projet en cours. ' +
             'Assure-toi d\'avoir sauvegardé ce que tu veux garder.',
    confirmLabel: 'Charger',
    cancelLabel: 'Annuler',
    danger: false
  });

  if (confirmed) {
    const input = document.getElementById('input-project-file');
    if (input) {
      Persistence._pendingImportFromWelcome = false;
      input.click();
    }
  }
});
// Bouton "Mes projets" — ouvre la liste des histoires
document.getElementById('btn-projects').addEventListener('click', () => {
  openProjectsModal();
});


// ----------------------------------------------------------
// Modal "Mes projets"
// ----------------------------------------------------------
async function openProjectsModal(options = {}) {
  const { autoRename = false } = options;

  // Supprime un éventuel modal déjà ouvert
  document.querySelectorAll('.app-projects-backdrop').forEach(el => el.remove());

  const projects = await Persistence.listProjects();
  const currentId = Persistence.getCurrentProjectId();

  // --- État de la sélection multiple ---
  const selectedIds = new Set();

  const backdrop = document.createElement('div');
  backdrop.className = 'app-projects-backdrop';

  let listHTML = '';
  if (!projects.length) {
    listHTML = `<p class="app-projects-empty">Aucun projet pour le moment.</p>`;
  } else {
    listHTML = projects.map(p => {
      const isCurrent = p.id === currentId;
      const date = p.updatedAt
        ? new Date(p.updatedAt).toLocaleString('fr-FR', {
            day: '2-digit', month: '2-digit', year: 'numeric',
            hour: '2-digit', minute: '2-digit'
          })
        : '—';
      return `
        <div class="app-project-item${isCurrent ? ' active' : ''}" data-project-id="${p.id}">
          <div class="app-project-hint">Cliquez pour charger</div>
          <div class="app-project-name">
            <span class="app-project-name-text">${escapeHtml(p.name)}</span>
            ${isCurrent ? '<span class="app-project-badge">Actif</span>' : ''}
          </div>
          <div class="app-project-actions">
            <button class="app-project-btn app-project-preview-btn" data-action="preview" title="Afficher un aperçu de la page 1">
              <span class="app-project-btn-icon">👁</span>
            </button>
            <button class="app-project-btn" data-action="rename">
              <span class="app-project-btn-icon">✎</span> Renommer
            </button>
            <button class="app-project-btn danger" data-action="delete">
              <span class="app-project-btn-icon">🗑</span> Supprimer
            </button>
            <span class="app-project-date">${date}</span>
          </div>
          <div class="app-project-thumb" hidden></div>
        </div>
      `;
    }).join('');
  }

  backdrop.innerHTML = `
    <div class="app-projects-modal">
      <div class="app-projects-header">
        <h3>📁 Projets en cours</h3>
      </div>
      <div class="app-projects-body">
        ${listHTML}
      </div>
      <div class="app-projects-footer">
        <button class="app-projects-new">＋ Nouveau projet</button>
        <div class="app-projects-footer-right">
          <button class="app-projects-select-all" ${projects.length < 2 ? 'hidden' : ''}>Tout sélectionner</button>
          <button class="app-projects-delete-selection" hidden>🗑 Supprimer la sélection</button>
          <button class="app-projects-ok">OK</button>
        </div>
      </div>
    </div>
  `;

  const deleteSelectionBtn = backdrop.querySelector('.app-projects-delete-selection');
  const selectAllBtn = backdrop.querySelector('.app-projects-select-all');

  // --- Met à jour l'état visuel de la sélection + les boutons ---
  const refreshSelectionUI = () => {
    // "single-selected" est vrai uniquement quand un seul projet
    // est sélectionné : sert au CSS pour afficher le message
    // "Cliquez pour charger" (on ne veut pas l'afficher quand
    // l'utilisateur a sélectionné plusieurs projets d'un coup).
    const isSingleSelection = selectedIds.size === 1;
    backdrop.querySelectorAll('.app-project-item').forEach(item => {
      const isSelected = selectedIds.has(item.dataset.projectId);
      item.classList.toggle('selected', isSelected);
      item.classList.toggle('single-selected', isSelected && isSingleSelection);
    });

    // Bouton "Supprimer la sélection" : visible dès 1 item sélectionné.
    if (selectedIds.size >= 1) {
      deleteSelectionBtn.hidden = false;
      deleteSelectionBtn.textContent = `🗑 Supprimer la sélection (${selectedIds.size})`;
    } else {
      deleteSelectionBtn.hidden = true;
    }

    // Bouton toggle "Tout sélectionner" / "Tout désélectionner".
    // Masqué s'il y a moins de 2 projets (rien à sélectionner en masse).
    if (selectAllBtn && projects.length >= 2) {
      selectAllBtn.textContent = selectedIds.size === projects.length
        ? 'Tout désélectionner'
        : 'Tout sélectionner';
    }
  };

  // --- Fermeture ---
  const close = () => {
    closeModalAnimated(backdrop, () => {
      backdrop.remove();
      window.removeEventListener('keydown', onKeyDown);
    });
  };
  const onKeyDown = (e) => {
    if (e.key === 'Escape') {
      // Échap : vide la sélection si elle existe, sinon ferme la modale.
      if (selectedIds.size > 0) {
        selectedIds.clear();
        refreshSelectionUI();
      } else {
        close();
      }
    }
  };

  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) close();
  });
  backdrop.querySelector('.app-projects-ok').addEventListener('click', close);
  window.addEventListener('keydown', onKeyDown);

  // --- Créer un nouveau projet ---
  backdrop.querySelector('.app-projects-new').addEventListener('click', async () => {
    await handleNewProject(backdrop);
  });

  // --- Bouton "Tout sélectionner" / "Tout désélectionner" ---
  if (selectAllBtn) {
    selectAllBtn.addEventListener('click', () => {
      if (selectedIds.size === projects.length) {
        // Tout est sélectionné → on désélectionne tout.
        selectedIds.clear();
      } else {
        // Sinon (aucun ou partiel) → on sélectionne tout.
        for (const p of projects) selectedIds.add(p.id);
      }
      refreshSelectionUI();
    });
  }

  // --- Supprimer la sélection groupée ---
  deleteSelectionBtn.addEventListener('click', async () => {
    const ids = Array.from(selectedIds);
    await handleDeleteProjects(ids, backdrop);
  });

  // --- Handlers par item (rename/delete unitaires + sélection multiple) ---
  backdrop.querySelectorAll('.app-project-item').forEach(item => {
    const projectId = item.dataset.projectId;

    // Boutons individuels (Renommer / Supprimer) — inchangés.
    item.querySelectorAll('.app-project-btn').forEach(btn => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const action = btn.dataset.action;
        if (action === 'rename') {
          handleRenameProject(item, projectId);
        } else if (action === 'delete') {
          await handleDeleteProject(projectId, backdrop);
        } else if (action === 'preview') {
          await handleToggleProjectPreview(item, projectId);
        }
      });
    });

    // Clic sur la ligne : sélection (simple) ou ouverture (re-clic).
    item.addEventListener('click', async (e) => {
      if (e.target.closest('.app-project-btn')) return;
      if (e.target.tagName === 'INPUT') return;
      // Garde-fou pour les doubles-clics rapides : si un `dblclick`
      // a déjà déclenché l'ouverture et supprimé la modale, le 2e
      // `click` ne doit rien faire.
      if (!backdrop.isConnected) return;

      const isCtrl = e.ctrlKey || e.metaKey;

      // Ctrl+clic (ou Cmd+clic sur Mac) = toggle de l'item.
      // Ne déclenche JAMAIS l'ouverture, même si l'item devient
      // temporairement le seul sélectionné.
      if (isCtrl) {
        e.preventDefault();
        if (selectedIds.has(projectId)) {
          selectedIds.delete(projectId);
        } else {
          selectedIds.add(projectId);
        }
        refreshSelectionUI();
        return;
      }

      // Clic simple sans modificateur.
      const isAloneSelected = selectedIds.size === 1 && selectedIds.has(projectId);

      if (isAloneSelected) {
        // Re-clic sur un projet déjà sélectionné seul → OUVRIR.
        await handleOpenProject(projectId, backdrop);
      } else {
        // 1er clic (ou clic sur un projet dans une multi-sélection)
        // → sélectionne ce projet UNIQUEMENT, efface le reste.
        selectedIds.clear();
        selectedIds.add(projectId);
        refreshSelectionUI();
      }
    });

    // Double-clic rapide → ouvrir immédiatement, sans attendre
    // un éventuel re-clic. Le `dblclick` natif se déclenche après
    // le 2e `click` : le `!backdrop.isConnected` du handler `click`
    // évite un double appel à `handleOpenProject`.
    item.addEventListener('dblclick', async (e) => {
      if (e.target.closest('.app-project-btn')) return;
      if (e.target.tagName === 'INPUT') return;
      if (!backdrop.isConnected) return;
      await handleOpenProject(projectId, backdrop);
    });
  });

  document.body.appendChild(backdrop);

  // Si autoRename demandé, ouvre directement l'édition du projet courant
  if (autoRename) {
    const currentItem = backdrop.querySelector(`.app-project-item[data-project-id="${currentId}"]`);
    if (currentItem) {
      setTimeout(() => {
        const renameBtn = currentItem.querySelector('.app-project-btn[data-action="rename"]');
        if (renameBtn) renameBtn.click();
      }, 50);
    }
  }
}

// Petite fonction utilitaire pour échapper le HTML (au cas où un nom contient <, >, &…)
function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}
// Met à jour l'indicateur du projet courant
async function updateProjectIndicator() {
  const el = document.getElementById('app-project-name');
  const pageEl = document.getElementById('app-page-name');
  if (!el) return;

  try {
    // Nom du projet (histoire)
    const projects = await Persistence.listProjects();
    const currentId = Persistence.getCurrentProjectId();
    const current = projects.find(p => p.id === currentId);
    const displayName = current ? (current.name || 'Sans titre') : 'Sans titre';
    // Si l'utilisateur est en train de renommer (un <input> est
    // présent), on ne touche à rien : sinon on écrase sa saisie
    // en cours.
    if (!el.querySelector('input')) {
      el.textContent = displayName;
      el.title = `Histoire en cours : ${displayName} (double-cliquez pour renommer)`;
    }

    // Message d'invitation si le nom est encore celui par défaut.
    // Le hint est un élément séparé pour pouvoir le styliser
    // (gris, italique) sans polluer le nom lui-même.
    const hintEl = document.getElementById('app-project-hint');
    if (hintEl) {
      const DEFAULT_NAMES = ['Nouvelle histoire', 'Sans titre', 'Nouveau projet'];
      const isDefault = DEFAULT_NAMES.includes(displayName);
      hintEl.textContent = '(cliquez 2× pour nommer votre projet)';
      hintEl.hidden = !isDefault;
    }

    // Nom de la page courante
    if (pageEl) {
      const pages = Persistence.listPages();
      const currentPageId = Persistence.getCurrentPageId();
      const page = pages.find(p => p.id === currentPageId);
      if (page) {
        pageEl.textContent = page.name || 'Sans titre';
        pageEl.title = `Page en cours : ${page.name}`;
        pageEl.style.display = '';
      } else {
        pageEl.textContent = '';
        pageEl.style.display = 'none';
      }
    }
  } catch (err) {
    console.warn('[app] impossible de mettre à jour l\'indicateur', err);
  }
}

// ----------------------------------------------------------
// Supprime plusieurs projets en une seule fois.
// Une confirmation groupée (au lieu de N modales successives),
// puis suppression séquentielle via Persistence.deleteProject
// (qui gère déjà la bascule automatique si le projet courant
// est dans la liste, et la création d'un "Sans titre" si c'est
// le dernier projet du projet).
// ----------------------------------------------------------
async function handleDeleteProjects(projectIds, backdrop) {
  if (!projectIds || !projectIds.length) return;

  const list = await Persistence.listProjects();
  const projects = projectIds
    .map(id => list.find(p => p.id === id))
    .filter(Boolean);
  if (!projects.length) return;

  const currentId = Persistence.getCurrentProjectId();
  const containsCurrent = projectIds.includes(currentId);

  const count = projects.length;

  // Limite l'énumération à 3 noms max. Au-delà, on tronque avec
  // « … et N autres ». Sinon la modale de confirmation devient
  // illisible (cas typique : 173 projets tous nommés pareil).
  let names;
  if (count <= 3) {
    names = projects.map(p => `« ${p.name} »`).join(', ');
  } else {
    const first3 = projects.slice(0, 3).map(p => `« ${p.name} »`).join(', ');
    names = `${first3} … et ${count - 3} autre${count - 3 > 1 ? 's' : ''}`;
  }

  const message =
    `Supprimer ${count} projet${count > 1 ? 's' : ''} ? ` +
    `${count === 1 ? 'Le projet' : 'Les projets'} ${names} ` +
    `et tous ${count === 1 ? 'ses' : 'leurs'} dessins et images seront ` +
    `définitivement supprimé${count > 1 ? 's' : ''}.` +
    (containsCurrent
      ? ' Comme l\'un d\'eux est le projet actif, un autre projet sera ' +
        'automatiquement ouvert (ou un nouveau projet vide sera créé si ' +
        'aucun autre n\'existe).'
      : '');

  const confirmed = await showConfirmDialog({
    title: count === 1 ? 'Supprimer le projet ?' : 'Supprimer les projets ?',
    message,
    confirmLabel: 'Supprimer',
    danger: true
  });

  if (!confirmed) return;

  let allOk = true;
  for (const id of projectIds) {
    const ok = await Persistence.deleteProject(id);
    if (!ok) allOk = false;
  }

  // Ferme et rouvre la modal pour rafraîchir la liste.
  backdrop.remove();
  openProjectsModal();

  if (!allOk) {
    alert('Certains projets n\'ont pas pu être supprimés.');
  }
}

// ----------------------------------------------------------
// Ouvre un projet et ferme la modal
// ----------------------------------------------------------
async function handleOpenProject(projectId, backdrop) {
  const currentId = Persistence.getCurrentProjectId();
  if (projectId === currentId) {
    backdrop.remove();
    return;
  }
  const ok = await Persistence.openProject(projectId);
  if (ok) {
    backdrop.remove();
    // updateProjectIndicator est déclenché par store:changed
  } else {
    alert('Impossible d\'ouvrir ce projet.');
  }
}

// ----------------------------------------------------------
// Crée un nouveau projet
// ----------------------------------------------------------
async function handleNewProject(backdrop) {
  const name = prompt('Nom du nouveau projet :', 'Nouveau projet');
  if (!name || !name.trim()) return;

  const ok = await Persistence.createProject(name.trim());
  if (ok) {
    // Rafraîchit la modal pour voir le nouveau projet
    backdrop.remove();
    openProjectsModal();
  } else {
    alert('Impossible de créer le projet.');
  }
}

// ----------------------------------------------------------
// Renomme un projet (édition in-place)
// ----------------------------------------------------------
function handleRenameProject(itemEl, projectId) {
  const nameEl = itemEl.querySelector('.app-project-name');
  if (!nameEl) return;

  // Récupère le nom actuel (texte du span, sans le badge "Actif")
  const currentName = nameEl.childNodes[0]?.textContent?.trim() || '';

  // Remplace le contenu par un input
  const originalHTML = nameEl.innerHTML;
  nameEl.innerHTML = '';
  const input = document.createElement('input');
  input.type = 'text';
  input.value = currentName;
  input.className = 'app-project-rename-input';
  nameEl.appendChild(input);
  input.focus();
  input.select();

  // Empêche les clics pendant l'édition de déclencher l'ouverture
  input.addEventListener('click', (e) => e.stopPropagation());
  input.addEventListener('mousedown', (e) => e.stopPropagation());

  const commit = async () => {
    const newName = input.value.trim();
    if (newName && newName !== currentName) {
      await Persistence.renameProject(projectId, newName);
    }
    // Reconstruit l'item (plus simple que de manipuler le DOM)
    const list = await Persistence.listProjects();
    const currentId = Persistence.getCurrentProjectId();
    const p = list.find(x => x.id === projectId);
    if (p) {
      rebuildProjectItem(itemEl, p, currentId);
    }
  };

  const cancel = () => {
    nameEl.innerHTML = originalHTML;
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
}

// ----------------------------------------------------------
// Reconstruit le contenu d'un item de projet (après renommage)
// ----------------------------------------------------------
function rebuildProjectItem(itemEl, project, currentId) {
  const isCurrent = project.id === currentId;
  const date = project.updatedAt
    ? new Date(project.updatedAt).toLocaleString('fr-FR', {
        day: '2-digit', month: '2-digit', year: 'numeric',
        hour: '2-digit', minute: '2-digit'
      })
    : '—';

  itemEl.className = 'app-project-item' + (isCurrent ? ' active' : '');
  itemEl.dataset.projectId = project.id;
  itemEl.innerHTML = `
    <div class="app-project-hint">Cliquez pour charger</div>
    <div class="app-project-name">
      <span class="app-project-name-text">${escapeHtml(project.name)}</span>
      ${isCurrent ? '<span class="app-project-badge">Actif</span>' : ''}
    </div>
    <div class="app-project-actions">
      <button class="app-project-btn app-project-preview-btn" data-action="preview" title="Afficher un aperçu de la page 1">
        <span class="app-project-btn-icon">👁</span>
      </button>
      <button class="app-project-btn" data-action="rename">
        <span class="app-project-btn-icon">✎</span> Renommer
      </button>
      <button class="app-project-btn danger" data-action="delete">
        <span class="app-project-btn-icon">🗑</span> Supprimer
      </button>
      <span class="app-project-date">${date}</span>
    </div>
    <div class="app-project-thumb" hidden></div>
  `;

  // Réattache les handlers
  const projectId = project.id;
  itemEl.querySelectorAll('.app-project-btn').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const action = btn.dataset.action;
      if (action === 'rename') {
        handleRenameProject(itemEl, projectId);
      } else if (action === 'delete') {
        const backdrop = itemEl.closest('.app-projects-backdrop');
        await handleDeleteProject(projectId, backdrop);
      }
    });
  });
  itemEl.addEventListener('click', async (e) => {
    if (e.target.closest('.app-project-btn')) return;
    if (e.target.tagName === 'INPUT') return;
    const backdrop = itemEl.closest('.app-projects-backdrop');
    await handleOpenProject(projectId, backdrop);
  });
}

// ----------------------------------------------------------
// Bascule l'affichage de la miniature d'aperçu d'un projet.
// Lazy load : ne charge qu'au premier clic, puis cache.
// ----------------------------------------------------------
async function handleToggleProjectPreview(item, projectId) {
  const thumb = item.querySelector('.app-project-thumb');
  if (!thumb) return;

  // Re-clic : on referme
  if (!thumb.hidden) {
    thumb.hidden = true;
    thumb.innerHTML = '';
    return;
  }

  // Ouvre + affiche un indicateur pendant le chargement
  thumb.hidden = false;
  thumb.innerHTML = '<div class="app-project-thumb-loading">Chargement de l\'aperçu…</div>';

  try {
    const svg = await getOrLoadProjectPreview(projectId);
    if (!svg) {
      thumb.innerHTML = '<div class="app-project-thumb-empty">Aucun aperçu disponible</div>';
      return;
    }
    thumb.innerHTML = svg;
  } catch (err) {
    console.error('[app] erreur chargement aperçu projet', err);
    thumb.innerHTML = '<div class="app-project-thumb-empty">Erreur de chargement</div>';
  }
}

// ----------------------------------------------------------
// Supprime un projet (avec confirmation custom)
// ----------------------------------------------------------
async function handleDeleteProject(projectId, backdrop) {
  const list = await Persistence.listProjects();
  const project = list.find(p => p.id === projectId);
  if (!project) return;

  const currentId = Persistence.getCurrentProjectId();
  const isCurrent = projectId === currentId;

  const confirmed = await showConfirmDialog({
    title: 'Supprimer le projet ?',
    message: `Le projet « ${project.name} » et tous ses dessins et images seront définitivement supprimés.` +
      (isCurrent ? ' Comme c\'est le projet actif, un nouveau projet vide sera automatiquement créé.' : ''),
    confirmLabel: 'Supprimer',
    danger: true
  });

  if (!confirmed) return;

  const ok = await Persistence.deleteProject(projectId);
  if (ok) {
    // Ferme et rouvre la modal pour rafraîchir
    backdrop.remove();
    openProjectsModal();
  } else {
    alert('Impossible de supprimer le projet.');
  }
}

// ----------------------------------------------------------
// Modale de confirmation custom (Promise<boolean>)
// ----------------------------------------------------------
function showConfirmDialog({ title, message, confirmLabel = 'Confirmer', cancelLabel = 'Annuler', danger = false }) {
  return new Promise((resolve) => {
    const backdrop = document.createElement('div');
    backdrop.className = 'app-confirm-backdrop';

    backdrop.innerHTML = `
      <div class="app-confirm-box">
        <h3>${escapeHtml(title)}</h3>
        <p>${escapeHtml(message)}</p>
        <div class="app-confirm-actions">
          <button class="app-confirm-cancel">${escapeHtml(cancelLabel)}</button>
          <button class="app-confirm-ok${danger ? ' danger' : ''}">${escapeHtml(confirmLabel)}</button>
        </div>
      </div>
    `;

    const close = (result) => {
      closeModalAnimated(backdrop, () => {
        backdrop.remove();
        window.removeEventListener('keydown', onKeyDown);
        resolve(result);
      });
    };

    const onKeyDown = (e) => {
      if (e.key === 'Escape') close(false);
      else if (e.key === 'Enter') close(true);
    };

    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) close(false);
    });
    backdrop.querySelector('.app-confirm-cancel').addEventListener('click', () => close(false));
    backdrop.querySelector('.app-confirm-ok').addEventListener('click', () => close(true));
    window.addEventListener('keydown', onKeyDown);

    document.body.appendChild(backdrop);
  });
}
// Pas de chargement automatique : on attend le choix de l'utilisateur
// sur l'écran d'accueil. C'est seulement après le clic sur un bouton
// que le projet sera chargé (ou créé).
initWelcomeScreen();

// Branche le listener d'édition du nom de projet (header).
// Cette fonction était déclarée mais jamais appelée : le double-clic
// sur #app-project-name ne faisait donc rien.
initProjectNameEditing();

// Met à jour à chaque fois que le store change (par exemple après un changement de projet)
// Debounce 200 ms pour éviter les rafales de requêtes IndexedDB pendant les drags/sliders.
let _indicatorDebounceTimer = null;
eventBus.on('store:changed', () => {
  if (_indicatorDebounceTimer) clearTimeout(_indicatorDebounceTimer);
  _indicatorDebounceTimer = setTimeout(() => {
    _indicatorDebounceTimer = null;
    updateProjectIndicator();
  }, 200);
});

// ----------------------------------------------------------
// Rend le nom du projet (dans le header) éditable au double-clic.
// - Double-clic → un <input> remplace le texte, focus + select.
// - Entrée ou blur → validation via Persistence.renameCurrentProject.
//   Le store se met à jour, ce qui déclenche updateProjectIndicator
//   (via le debounce 200ms sur store:changed) → le hint se met à
//   jour tout seul.
// - Échap → annulation, on restaure le texte d'origine.
// ----------------------------------------------------------
function initProjectNameEditing() {
  const el = document.getElementById('app-project-name');
  if (!el) return;

  // Double-clic (et non simple clic) pour déclencher l'édition.
  // C'est cohérent avec le hint affiché à côté du nom
  // (« cliquez 2× pour nommer votre projet ») et avec le titre
  // HTML (title="Cliquez pour renommer"). Un simple clic ne fait
  // rien : l'utilisateur peut cliquer par mégarde sans risque.
  el.addEventListener('dblclick', () => {
    if (el.querySelector('input')) return; // déjà en édition

    const currentName = el.textContent || '';
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'app-project-name-input';
    input.value = currentName;
    el.textContent = '';
    el.appendChild(input);
    input.focus();
    input.select();

    let committed = false;

    const finish = async (commit) => {
      if (committed) return;
      committed = true;

      const newName = input.value.trim();

      // Restaure l'affichage tout de suite (l'utilisateur ne doit
      // pas voir un input vide pendant la requête async).
      el.textContent = (commit && newName) ? newName : currentName;

      if (commit && newName && newName !== currentName) {
        try {
          await Persistence.renameCurrentProject(newName);
          // updateProjectIndicator sera appelé par store:changed
          // (debounce 200ms). Pas besoin de l'appeler manuellement.
        } catch (err) {
          console.error('[app] erreur renommage projet', err);
          el.textContent = currentName;
        }
      }
    };

    input.addEventListener('blur', () => finish(true));
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        input.blur();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        finish(false);
        input.blur();
      }
    });
  });
}

// ----------------------------------------------------------
// Ferme une modale avec une animation de fondu sortant
// ----------------------------------------------------------
// Utilisation :
//   closeModalAnimated(backdrop, () => {
//     backdrop.remove();              // action à faire après l'animation
//     window.removeEventListener(…);  // nettoyage éventuel
//   });
//
// - Si `backdrop` n'existe pas → on ne fait rien (sécurité)
// - Ajoute la classe `.is-closing` qui déclenche l'animation CSS
// - Après 150 ms, exécute le callback puis retire la classe
// ----------------------------------------------------------
function closeModalAnimated(backdrop, afterClose) {
  if (!backdrop) return;
  backdrop.classList.add('is-closing');
  setTimeout(() => {
    backdrop.classList.remove('is-closing');
    if (typeof afterClose === 'function') {
      afterClose();
    } else {
      backdrop.remove();
    }
  }, 150);
}

// Expose la fonction pour les autres modules
window.__closeModalAnimated = closeModalAnimated;
// Expose la fonction pour les autres modules (utile pour le Bloc 3c)
window.__refreshProjectIndicator = updateProjectIndicator;

// Debug : expose store et eventBus sur window pour inspection console
window.store = store;
window.eventBus = eventBus;
// Met en évidence l'onglet Retouche quand une image est sélectionnée
// (émis par Comp quand un objet image est sélectionné, par Planche
// quand une case contenant au moins une image est sélectionnée).
eventBus.on('image-selected', ({ assetId }) => {
  const retoucheBtn = document.querySelector('.tab-btn[data-space="retouche"]');
  if (retoucheBtn) {
    retoucheBtn.classList.toggle('has-image', !!assetId);
  }
});
window.Persistence = Persistence;