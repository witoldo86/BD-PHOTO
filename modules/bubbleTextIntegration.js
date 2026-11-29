// ============================================================
// bubbleTextIntegration.js
//
// Branche le moteur bubbleText.js sur les modules existants, sans modifier
// comp.js ni planche.js :
//   - Comp    : rendu du texte des bulles + éditeur « en place »
//   - Planche : rendu du texte des bulles
//
// En cas d'erreur, on retombe automatiquement sur le code d'origine.
// Désactivation d'urgence : ajouter ?bullesV1 à l'adresse de la page,
// ou exécuter localStorage.setItem('bulles:v1', '1') dans la console.
// ============================================================
import CompModule from './comp.js';
import PlancheModule from './planche.js';
import { buildFontOptionsHTML } from '../core/fonts.js';
import {
  createTextBox, layoutOffscreen, findBodyD, resolveLayout, resolveStyle,
  bubbleHtml, sanitizeRich, clampFrame, effectiveFrame, stripLocalFormatting
} from './bubbleText.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

export const ENABLED = (() => {
  try {
    return !(new URLSearchParams(location.search).has('bullesV1') ||
             localStorage.getItem('bulles:v1') === '1');
  } catch (e) { return true; }
})();

const rectD = (w, h) => `M0,0 L${w},0 L${w},${h} L0,${h} Z`;
const warn = (what, e) => console.warn('[bulles] ' + what + ' — comportement d\'origine conservé :', e);

// ------------------------------------------------------------
// Rendu (Comp et Planche)
// ------------------------------------------------------------
function makeForeignObject(obj, d) {
  const box = createTextBox({
    w: obj.w, h: obj.h, d: d || rectD(obj.w, obj.h),
    layout: resolveLayout(obj), style: resolveStyle(obj),
    html: bubbleHtml(obj), editable: false
  });
  const fo = document.createElementNS(SVG_NS, 'foreignObject');
  fo.setAttribute('x', 0);
  fo.setAttribute('y', 0);
  fo.setAttribute('width', obj.w);
  fo.setAttribute('height', obj.h);
  fo.setAttribute('data-bt', '1');
  fo.style.pointerEvents = 'none';
  fo.appendChild(box.root);
  layoutOffscreen(box);                                   // mise en page synchrone
  if (document.fonts && document.fonts.status !== 'loaded') {
    document.fonts.ready.then(() => { if (box.root.isConnected) box.update(); });
  }
  return fo;
}

function installRendering() {
  // --- Comp : le texte est construit dans _buildObjectNode
  const origBuild = CompModule._buildObjectNode;
  CompModule._buildObjectNode = function (obj, layer, renderOnly) {
    const g = origBuild.apply(this, arguments);
    if (!ENABLED || !obj || obj.type !== 'bubble') return g;
    try {
      const fo = [...g.children].find((n) => n.tagName && n.tagName.toLowerCase() === 'foreignobject');
      if (!fo) return g;                                       // bulle sans texte
      if (!renderOnly && this._bubbleEditObjId === obj.id) {   // l'éditeur affiche le texte
        fo.remove();
        return g;
      }
      fo.replaceWith(makeForeignObject(obj, findBodyD(g)));
    } catch (e) {
      console.warn('[bulles] rendu d\'origine conservé :', e);
    }
    return g;
  };

  // --- Planche : _appendBubbleText(g, obj) est appelée après le tracé du remplissage
  const origAppend = PlancheModule._appendBubbleText;
  PlancheModule._appendBubbleText = function (g, obj) {
    if (!ENABLED) return origAppend.apply(this, arguments);
    try {
      if (!((obj.textHtml && String(obj.textHtml).trim()) || (obj.text && String(obj.text).trim()))) return;
      g.appendChild(makeForeignObject(obj, findBodyD(g)));
    } catch (e) {
      console.warn('[bulles] rendu d\'origine conservé (Planche) :', e);
      return origAppend.apply(this, arguments);
    }
  };
}

// ------------------------------------------------------------
// Éditeur en place
// ------------------------------------------------------------
let session = null;

function injectCss() {
  if (document.getElementById('bt-css')) return;
  const st = document.createElement('style');
  st.id = 'bt-css';
  st.textContent = `
  .bt-host{position:fixed;left:0;top:0;z-index:9998;transform-origin:0 0}
  .bt-host .bt-text{outline:none;cursor:text;caret-color:#2563eb}
  .bt-guide{position:absolute;left:0;top:0;overflow:visible;pointer-events:none;background:none!important;border:0!important;margin:0;padding:0}
  .bt-frame{position:absolute;border:1.5px dashed #f59e0b;pointer-events:none;box-sizing:border-box}
  .bt-handle{position:absolute;background:#fff;border:1.5px solid #f59e0b;pointer-events:auto;box-sizing:border-box}
  .bt-toolbar{position:fixed;z-index:9999;background:#fff;border:1px solid #cbd5e1;border-radius:10px;
    box-shadow:0 8px 24px rgba(0,0,0,.18);padding:6px 8px;display:flex;flex-direction:column;gap:6px;
    font:12px system-ui,sans-serif;color:#1e293b;max-width:min(470px,96vw)}
  .bt-row{display:flex;flex-wrap:wrap;align-items:center;gap:6px}
  .bt-toolbar button,.bt-toolbar select{font:inherit;border:1px solid #cbd5e1;background:#fff;border-radius:6px;
    padding:3px 7px;cursor:pointer;color:inherit}
  .bt-toolbar button[aria-pressed="true"]{background:#dbeafe;border-color:#3b82f6}
  .bt-toolbar button.bt-primary{background:#2563eb;border-color:#2563eb;color:#fff}
  .bt-toolbar input[type=range]{width:90px;vertical-align:middle}
  .bt-toolbar input[type=color]{width:28px;height:24px;padding:0;border:1px solid #cbd5e1;border-radius:6px}
  .bt-sep{width:1px;height:18px;background:#e2e8f0}
  .bt-warn{color:#b91c1c;font-weight:600;display:none}
  .bt-lab{color:#64748b}
  .bt-grip{cursor:grab;user-select:none;color:#64748b;font-weight:600;padding:2px 4px}
  .bt-grip:active{cursor:grabbing}
  .bt-toolbar.bt-collapsed .bt-body{display:none}
  .wf-zone{margin-top:10px;padding-top:8px;border-top:1px solid #e2e8f0}
  .wf-zone-title{font-weight:600;font-size:12px;margin-bottom:4px}
  .wf-zone .prop-row{display:flex;align-items:center;gap:6px;margin:4px 0;flex-wrap:wrap}
  .wf-zone button{font:inherit;border:1px solid #cbd5e1;background:#fff;border-radius:6px;padding:2px 7px;cursor:pointer}
  .wf-zone button[aria-pressed="true"]{background:#dbeafe;border-color:#3b82f6}
  .wf-hint{font-size:11px;color:#b45309;margin:4px 0;min-height:0}`;
  document.head.appendChild(st);
}

const ALIGN_BTNS = [['left', '⇤', 'Aligner à gauche'], ['center', '☰', 'Centrer'],
                    ['right', '⇥', 'Aligner à droite'], ['justify', '≣', 'Justifier']];
const VALIGN_BTNS = [['top', '⤒', 'En haut'], ['middle', '↕', 'Au milieu'], ['bottom', '⤓', 'En bas']];

function toolbarHtml(style) {
  return `
  <div class="bt-row bt-head">
    <span class="bt-grip" data-c="grip" title="Glisser pour déplacer la barre">⠿ Déplacer</span>
    <span data-c="warn" class="bt-warn">⚠ Texte trop long</span>
    <span style="flex:1"></span>
    <button data-c="collapse" type="button" title="Réduire / agrandir la barre" aria-pressed="false">▾ Réduire</button>
    <button data-c="cancel" type="button">Annuler</button>
    <button data-c="done" type="button" class="bt-primary">Terminer</button>
  </div>
  <div class="bt-body">
  <div class="bt-row">
    <select data-c="font" title="Police">${buildFontOptionsHTML(style.fontFamily)}</select>
    <input data-c="size" type="range" min="5" max="70" step="1" value="${style.fontSize}" title="Taille (sélection)">
    <span data-c="size-val">${style.fontSize}</span>
    <input data-c="color" type="color" value="${style.color}" title="Couleur (sélection)">
    <button data-c="bold" type="button"><b>B</b></button>
    <button data-c="italic" type="button"><i>I</i></button>
    <button data-c="underline" type="button"><u>U</u></button>
  </div>
  <div class="bt-row">
    ${ALIGN_BTNS.map(([v, ic, t]) => `<button data-al="${v}" type="button" title="${t}" aria-pressed="false">${ic}</button>`).join('')}
    <span class="bt-sep"></span>
    ${VALIGN_BTNS.map(([v, ic, t]) => `<button data-va="${v}" type="button" title="${t}" aria-pressed="false">${ic}</button>`).join('')}
    <span class="bt-sep"></span>
    <select data-c="mode" title="Zone du texte">
      <option value="frame">Cadre libre</option>
      <option value="contour">Suivre le contour</option>
      <option value="rect">Rectangle</option>
    </select>
  </div>
  <div class="bt-row">
    <label><span class="bt-lab">Marge</span> <input data-c="margin" type="range" min="0" max="40" step="1"></label>
    <label><span class="bt-lab">Interligne</span> <input data-c="lh" type="range" min="0.8" max="2.5" step="0.05"></label>
  </div>
  <div class="bt-row">
    <label><input data-c="fit" type="checkbox"> Ajuster la taille à la validation</label>
    <button data-c="clearfmt" type="button" title="Retire les tailles, couleurs, gras… appliqués à des mots : le style de base de la bulle reprend la main">Effacer la mise en forme locale</button>
  </div>
  </div>`;
}

function startEdit(objId) {
  const comp = this;
  const found = comp._findObject(objId);
  if (!found || !found.obj || found.obj.type !== 'bubble') return;
  if (session) endSession(true);
  if (comp._bubbleEditActive) comp._endBubbleTextEdit();
  const obj = found.obj;
  const c = comp.store.getCase(comp.currentCaseId);
  if (!c || !comp.svgEl || !comp.svgEl.getScreenCTM()) throw new Error('surface SVG indisponible');

  injectCss();
  comp._bubbleEditActive = true;
  comp._bubbleEditObjId = objId;
  comp.render(comp.store.getState());                    // la bulle est redessinée sans son texte

  const gEl = [...comp.svgEl.querySelectorAll('g')].find((g) => g.dataset && g.dataset.objectId === objId);
  const d = (gEl && findBodyD(gEl)) || rectD(obj.w, obj.h);

  // Brouillon des réglages (rien n'est écrit dans la bulle avant « Terminer »)
  const draft = {
    layout: Object.assign({}, obj.textLayout || {}),
    style: Object.assign({}, resolveStyle(obj), { align: resolveStyle(obj).align })
  };
  const resolved = () => resolveLayout({ w: obj.w, h: obj.h, textLayout: draft.layout });

  // --- Position : repère local de la bulle → écran (zoom, déplacement, rotation inclus)
  const cx = obj.w / 2, cy = obj.h / 2;
  const m = comp.svgEl.getScreenCTM().translate(obj.x, obj.y).translate(cx, cy)
    .rotate(obj.rotation || 0).translate(-cx, -cy);
  const inv = m.inverse();
  const zoom = Math.hypot(m.a, m.b) || 1;
  const host = document.createElement('div');
  host.className = 'bt-host';
  host.style.width = obj.w + 'px';
  host.style.height = obj.h + 'px';
  host.style.transform = `matrix(${m.a},${m.b},${m.c},${m.d},${m.e},${m.f})`;

  const box = createTextBox({
    w: obj.w, h: obj.h, d, layout: resolved(), style: draft.style,
    html: bubbleHtml(obj), editable: true
  });
  box.text.contentEditable = 'true';
  box.text.spellcheck = false;

  const guide = document.createElementNS(SVG_NS, 'svg');
  guide.setAttribute('class', 'bt-guide');
  guide.setAttribute('width', obj.w);
  guide.setAttribute('height', obj.h);
  const gp = document.createElementNS(SVG_NS, 'path');
  gp.setAttribute('d', d);
  gp.setAttribute('fill', 'none');
  gp.setAttribute('stroke-width', '2');
  gp.setAttribute('stroke-dasharray', '6 4');
  gp.setAttribute('vector-effect', 'non-scaling-stroke');
  guide.appendChild(gp);

  const frameEl = document.createElement('div');
  frameEl.className = 'bt-frame';
  frameEl.style.display = 'none';

  host.append(box.root, guide, frameEl);
  document.body.appendChild(host);
  box.update();

  // --- Barre d'outils
  const tb = document.createElement('div');
  tb.className = 'bt-toolbar';
  tb.innerHTML = toolbarHtml(draft.style);
  document.body.appendChild(tb);
  const q = (s) => tb.querySelector(s);

  // La barre ne doit jamais masquer le texte en cours d'édition : elle se place sous
  // l'ensemble (bulle + texte qui déborde), sinon au-dessus, sinon sur le côté.
  let userMoved = false;
  const clampToViewport = () => {
    const th = tb.offsetHeight, tw = tb.offsetWidth;
    tb.style.left = Math.max(8, Math.min(window.innerWidth - tw - 8, parseFloat(tb.style.left) || 8)) + 'px';
    tb.style.top = Math.max(8, Math.min(window.innerHeight - th - 8, parseFloat(tb.style.top) || 8)) + 'px';
  };
  function contentRect() {
    const r = host.getBoundingClientRect();
    const t = box.text.getBoundingClientRect();           // le bloc de texte grandit avec son contenu
    return {
      left: Math.min(r.left, t.left), top: Math.min(r.top, t.top),
      right: Math.max(r.right, t.right), bottom: Math.max(r.bottom, t.bottom)
    };
  }
  function placeToolbar() {
    if (userMoved) { clampToViewport(); return; }
    const c = contentRect();
    const th = tb.offsetHeight, tw = tb.offsetWidth, gap = 16, vw = window.innerWidth, vh = window.innerHeight;
    const cxMid = c.left + (c.right - c.left) / 2 - tw / 2;
    let left = cxMid, top;
    if (c.bottom + gap + th <= vh - 8) top = c.bottom + gap;                 // sous le texte
    else if (c.top - gap - th >= 8) top = c.top - gap - th;                  // au-dessus
    else if (c.right + gap + tw <= vw - 8) { left = c.right + gap; top = Math.max(8, c.top); }   // à droite
    else if (c.left - gap - tw >= 8) { left = c.left - gap - tw; top = Math.max(8, c.top); }     // à gauche
    else { left = vw - tw - 8; top = vh - th - 8; }                          // pas de place : coin de la fenêtre
    tb.style.left = Math.max(8, Math.min(vw - tw - 8, left)) + 'px';
    tb.style.top = Math.max(8, Math.min(vh - th - 8, top)) + 'px';
  }

  // Déplacement manuel de la barre (poignée « ⠿ Déplacer »)
  tb.querySelector('[data-c="grip"]').addEventListener('mousedown', (e) => {
    e.preventDefault();
    e.stopPropagation();
    userMoved = true;
    const sx = e.clientX, sy = e.clientY;
    const l0 = parseFloat(tb.style.left) || 0, t0 = parseFloat(tb.style.top) || 0;
    const move = (ev) => {
      tb.style.left = (l0 + ev.clientX - sx) + 'px';
      tb.style.top = (t0 + ev.clientY - sy) + 'px';
      clampToViewport();
    };
    const up = () => { window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  });

  // --- Frame (mode « Cadre libre ») : 8 poignées + déplacement
  const HANDLES = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];
  const hs = Math.max(8, 12 / zoom);
  const handleEls = {};
  HANDLES.forEach((k) => {
    const h = document.createElement('div');
    h.className = 'bt-handle';
    h.dataset.h = k;
    h.style.width = h.style.height = hs + 'px';
    h.style.cursor = (k.length === 2 ? (k === 'nw' || k === 'se' ? 'nwse' : 'nesw') : (k === 'n' || k === 's' ? 'ns' : 'ew')) + '-resize';
    frameEl.appendChild(h);
    handleEls[k] = h;
  });
  const grip = document.createElement('div');
  grip.className = 'bt-handle';
  grip.dataset.h = 'move';
  grip.style.cssText += `width:${hs * 1.6}px;height:${hs * 1.6}px;cursor:move;border-radius:50%;left:50%;top:${-hs * 2.4}px;margin:0 0 0 ${-hs * 0.8}px`;
  frameEl.appendChild(grip);

  function layoutFrame() {
    const L = resolved();
    frameEl.style.display = L.mode === 'frame' ? 'block' : 'none';
    if (L.mode !== 'frame') return;
    const f = effectiveFrame(L, obj.w, obj.h, d);
    Object.assign(frameEl.style, {
      left: f.x * obj.w + 'px', top: f.y * obj.h + 'px', width: f.w * obj.w + 'px', height: f.h * obj.h + 'px'
    });
    const pos = { nw: [0, 0], n: [.5, 0], ne: [1, 0], e: [1, .5], se: [1, 1], s: [.5, 1], sw: [0, 1], w: [0, .5] };
    HANDLES.forEach((k) => {
      handleEls[k].style.left = `calc(${pos[k][0] * 100}% - ${hs / 2}px)`;
      handleEls[k].style.top = `calc(${pos[k][1] * 100}% - ${hs / 2}px)`;
    });
  }

  const toLocal = (ev) => new DOMPoint(ev.clientX, ev.clientY).matrixTransform(inv);

  frameEl.addEventListener('mousedown', (ev) => {
    const hEl = ev.target.closest('.bt-handle');
    if (!hEl) return;
    ev.preventDefault();
    ev.stopPropagation();
    const kind = hEl.dataset.h;
    const p0 = toLocal(ev);
    const f0 = Object.assign({}, effectiveFrame(resolved(), obj.w, obj.h, d));
    const move = (e) => {
      const p = toLocal(e);
      const dx = (p.x - p0.x) / obj.w, dy = (p.y - p0.y) / obj.h;
      let { x, y, w, h } = f0;
      if (kind === 'move') { x += dx; y += dy; }
      else {
        if (kind.includes('w')) { x += dx; w -= dx; }
        if (kind.includes('e')) { w += dx; }
        if (kind.includes('n')) { y += dy; h -= dy; }
        if (kind.includes('s')) { h += dy; }
      }
      draft.layout.frame = clampFrame({ x, y, w, h });
      refresh();
    };
    const up = () => {
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  });

  // --- Rafraîchissement
  function syncControls() {
    const L = resolved();
    q('[data-c="mode"]').value = L.mode;
    q('[data-c="margin"]').value = L.margin;
    q('[data-c="lh"]').value = draft.style.lineHeight;
    q('[data-c="fit"]').checked = L.fit;
    tb.querySelectorAll('[data-al]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.al === draft.style.align)));
    tb.querySelectorAll('[data-va]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.va === L.vAlign)));
  }
  function refresh() {
    box.update({ layout: resolved(), style: draft.style });
    gp.setAttribute('stroke', box.overflow ? '#dc2626' : '#3b82f6');
    q('[data-c="warn"]').style.display = box.overflow ? 'inline' : 'none';
    layoutFrame();
    syncControls();
    placeToolbar();
  }

  // --- Mise en forme du texte riche (sélection)
  let saved = null;
  const onSel = () => {
    const s = document.getSelection();
    if (s && s.rangeCount && box.text.contains(s.anchorNode) && box.text.contains(s.focusNode)) {
      saved = s.getRangeAt(0).cloneRange();
      const el = s.anchorNode.nodeType === 1 ? s.anchorNode : s.anchorNode.parentElement;
      if (el) {
        const cs = getComputedStyle(el);
        q('[data-c="size"]').value = q('[data-c="size-val"]').textContent = Math.round(parseFloat(cs.fontSize));
        const hex = cs.color.match(/\d+/g);
        if (hex && hex.length >= 3) q('[data-c="color"]').value = '#' + hex.slice(0, 3).map((n) => (+n).toString(16).padStart(2, '0')).join('');
      }
    }
  };
  const restore = () => {
    box.text.focus();
    if (!saved) return;
    const s = document.getSelection();
    s.removeAllRanges();
    s.addRange(saved);
  };
  const exec = (cmd, val) => {
    restore();
    try { document.execCommand('styleWithCSS', false, true); } catch (e) {}
    document.execCommand(cmd, false, val);
    onSel();
    refresh();
  };
  const applySize = (px) => {
    restore();
    try { document.execCommand('styleWithCSS', false, false); } catch (e) {}
    document.execCommand('fontSize', false, '7');
    box.text.querySelectorAll('font[size="7"]').forEach((font) => {
      const span = document.createElement('span');
      span.style.fontSize = px + 'px';
      while (font.firstChild) span.appendChild(font.firstChild);
      font.replaceWith(span);
      try { const r = document.createRange(); r.selectNodeContents(span); saved = r.cloneRange(); } catch (e) {}
    });
    try { document.execCommand('styleWithCSS', false, true); } catch (e) {}
    restore();
    refresh();
  };

  // --- Événements de la barre
  tb.addEventListener('mousedown', (e) => {                // garde la sélection dans le texte
    if (!e.target.closest('select,input')) e.preventDefault();
  });
  tb.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.al) { draft.style.align = b.dataset.al; refresh(); }
    else if (b.dataset.va) { draft.layout.vAlign = b.dataset.va; refresh(); }
    else if (b.dataset.c === 'bold') exec('bold');
    else if (b.dataset.c === 'italic') exec('italic');
    else if (b.dataset.c === 'underline') exec('underline');
    else if (b.dataset.c === 'collapse') {
      const on = !tb.classList.contains('bt-collapsed');
      tb.classList.toggle('bt-collapsed', on);
      b.setAttribute('aria-pressed', String(on));
      b.textContent = on ? '▸ Agrandir' : '▾ Réduire';
      placeToolbar();
    }
    else if (b.dataset.c === 'clearfmt') {
      box.text.innerHTML = stripLocalFormatting(box.text.innerHTML);
      refresh();
    }
    else if (b.dataset.c === 'done') commit();
    else if (b.dataset.c === 'cancel') cancel();
  });
  tb.addEventListener('input', (e) => {
    const c = e.target.dataset && e.target.dataset.c;
    if (c === 'size') q('[data-c="size-val"]').textContent = e.target.value;
    else if (c === 'margin') { draft.layout.margin = +e.target.value; refresh(); }
    else if (c === 'lh') { draft.style.lineHeight = +e.target.value; refresh(); }
  });
  tb.addEventListener('change', (e) => {
    const c = e.target.dataset && e.target.dataset.c;
    if (c === 'font') exec('fontName', e.target.value);
    else if (c === 'color') exec('foreColor', e.target.value);
    else if (c === 'size') applySize(+e.target.value);
    else if (c === 'fit') { draft.layout.fit = e.target.checked; refresh(); }
    else if (c === 'mode') {
      draft.layout.mode = e.target.value;
      delete draft.layout.margin;                          // marge par défaut du nouveau mode
      refresh();
    }
  });

  // --- Saisie
  let typing = 0;
  box.text.addEventListener('input', () => {
    clearTimeout(typing);
    typing = setTimeout(refresh, 40);
  });
  box.root.addEventListener('mousedown', (e) => {
    if (!box.text.contains(e.target)) { e.preventDefault(); box.text.focus(); }
  });
  box.text.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); cancel(); }
    else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); commit(); }
  });
  box.text.addEventListener('paste', (e) => {              // collage : texte brut uniquement
    e.preventDefault();
    const t = (e.clipboardData || window.clipboardData).getData('text/plain');
    document.execCommand('insertText', false, t);
  });
  document.addEventListener('selectionchange', onSel);

  // --- Panneau de droite de Comp : ses réglages restent utilisables pendant l'édition
  //     (un clic dedans ne ferme plus l'éditeur ; l'aperçu suit les changements)
  const panels = [comp.textPropsEl, comp.propsEl].filter(Boolean);
  const inPanel = (t) => panels.some((el) => el.contains(t));
  let baseStyle = JSON.stringify(resolveStyle(obj));
  let baseLayout = JSON.stringify(obj.textLayout || {});
  const syncFromObject = () => {
    if (!session) return;
    let changed = false;
    const cur = resolveStyle(obj), old = JSON.parse(baseStyle);
    Object.keys(cur).forEach((k) => { if (cur[k] !== old[k]) { draft.style[k] = cur[k]; changed = true; } });
    baseStyle = JSON.stringify(cur);
    const curLayout = JSON.stringify(obj.textLayout || {});
    if (curLayout !== baseLayout) {
      draft.layout = Object.assign({}, obj.textLayout || {});
      baseLayout = curLayout;
      changed = true;
    }
    if (changed) refresh();
  };
  const onPanelEvent = () => setTimeout(syncFromObject, 0);
  const panelEvents = ['input', 'change', 'click'];
  panels.forEach((el) => panelEvents.forEach((t) => el.addEventListener(t, onPanelEvent, true)));
  const offPanel = () => panels.forEach((el) => panelEvents.forEach((t) => el.removeEventListener(t, onPanelEvent, true)));

  const onDocMouseDown = (ev) => {
    if (!session) return;
    if (tb.contains(ev.target) || host.contains(ev.target) || inPanel(ev.target)) return;
    ev.stopPropagation();
    ev.preventDefault();
    commit();
  };
  document.addEventListener('mousedown', onDocMouseDown, true);
  window.addEventListener('resize', placeToolbar);

  // --- Validation / annulation
  function commit() {
    if (!session) return;
    const newHtml = sanitizeRich(box.text.innerHTML);
    const newPlain = box.text.textContent || '';
    const newLayout = Object.assign({}, draft.layout);
    const newStyle = Object.assign({}, obj.textStyle || {}, draft.style);
    const changed = newHtml !== sanitizeRich(obj.textHtml || '') ||
      JSON.stringify(newLayout) !== JSON.stringify(obj.textLayout || {}) ||
      JSON.stringify(Object.assign({}, resolveStyle(obj), newStyle)) !== JSON.stringify(resolveStyle(obj));
    if (changed) {
      comp._pushHistory();
      comp.store.update(() => {
        obj.textHtml = newHtml;
        obj.text = newPlain;
        obj.textLayout = newLayout;
        obj.textStyle = Object.assign({}, resolveStyle(obj), newStyle);
        const cc = comp.store.getCase(comp.currentCaseId);
        if (cc) cc.modified = true;
      });
    }
    endSession(false);
  }
  function cancel() { endSession(false); }

  session = { comp, host, tb, onSel, onDocMouseDown, onResize: placeToolbar, offPanel, objId };
  refresh();
  placeToolbar();
  requestAnimationFrame(() => {
    placeToolbar();
    box.text.focus();
    const r = document.createRange();                      // curseur en fin de texte
    r.selectNodeContents(box.text);
    r.collapse(false);
    const s = document.getSelection();
    s.removeAllRanges();
    s.addRange(r);
  });
}

/** Ferme l'éditeur (nettoyage) puis redessine la scène pour réafficher le texte. */
function endSession(silent) {
  const s = session;
  if (!s) return;
  session = null;
  document.removeEventListener('selectionchange', s.onSel);
  document.removeEventListener('mousedown', s.onDocMouseDown, true);
  window.removeEventListener('resize', s.onResize);
  if (s.offPanel) s.offPanel();
  s.host.remove();
  s.tb.remove();
  const comp = s.comp;
  comp._bubbleEditActive = false;
  comp._bubbleEditObjId = null;
  comp._bubbleEditCommit = null;
  if (!silent) {
    try { comp.render(comp.store.getState()); } catch (e) { console.warn('[bulles] rendu après édition :', e); }
  }
}

function installEditor() {
  const origStart = CompModule.startBubbleTextEdit;
  const origEnd = CompModule._endBubbleTextEdit;

  CompModule.startBubbleTextEdit = function (objId) {
    if (!ENABLED) return origStart.call(this, objId);
    try {
      return startEdit.call(this, objId);
    } catch (e) {
      console.error('[bulles] éditeur en place indisponible, retour à l\'éditeur d\'origine :', e);
      try { endSession(true); } catch (e2) {}
      this._bubbleEditObjId = null;
      this._bubbleEditActive = false;
      return origStart.call(this, objId);
    }
  };

  CompModule._endBubbleTextEdit = function () {
    if (session) { endSession(false); return; }
    return origEnd.apply(this, arguments);
  };
}


// ------------------------------------------------------------
// Panneau de droite de Comp (tiroir « Outils texte » d'une bulle)
// ------------------------------------------------------------
function findBoxApi(comp, obj) {
  const g = [...comp.svgEl.querySelectorAll('g')].find((n) => n.dataset && n.dataset.objectId === obj.id);
  const root = g && g.querySelector('.bt-root');
  return root ? root._bt : null;
}

function decoratePanel(comp) {
  const el = comp.textPropsEl;
  if (!el || !comp.selectedObjectId) return;
  if (comp._multiSelectMode && comp._multiSelection && comp._multiSelection.size > 0) return;
  const found = comp._findObject(comp.selectedObjectId);
  if (!found || !found.obj || found.obj.type !== 'bubble') return;
  if (!el.querySelector('#comp-bub-fontsize')) return;          // tiroir non rempli
  injectCss();
  const obj = found.obj;
  const L = resolveLayout(obj);

  const sec = document.createElement('div');
  sec.className = 'wf-zone';
  sec.innerHTML = `
    <div class="wf-zone-title">Zone du texte</div>
    <div class="prop-row"><label for="wf-mode">Mode</label>
      <select id="wf-mode">
        <option value="frame">Cadre libre</option>
        <option value="contour">Suivre le contour</option>
        <option value="rect">Rectangle</option>
      </select></div>
    <div class="prop-row"><label for="wf-margin">Marge</label>
      <input id="wf-margin" type="range" min="0" max="40" step="1"><span id="wf-margin-val"></span> px</div>
    <div class="prop-row"><label>Vertical</label>
      ${VALIGN_BTNS.map(([v, ic, t]) => `<button type="button" data-va="${v}" title="${t}" aria-pressed="false">${ic}</button>`).join('')}</div>
    <div class="prop-row"><label><input id="wf-fit" type="checkbox"> Ajuster la taille automatiquement</label></div>
    <div id="wf-hint" class="wf-hint"></div>
    <div class="prop-row"><button type="button" id="wf-clear" title="Retire les tailles, couleurs, gras… appliqués à des mots : le style de base de la bulle reprend la main">Effacer la mise en forme locale</button></div>`;
  el.appendChild(sec);

  const q = (s) => sec.querySelector(s);
  q('#wf-mode').value = L.mode;
  q('#wf-margin').value = L.margin;
  q('#wf-margin-val').textContent = Math.round(L.margin);
  q('#wf-fit').checked = L.fit;
  sec.querySelectorAll('[data-va]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.va === L.vAlign)));

  const ensure = () => (obj.textLayout = obj.textLayout || {});
  const save = () => comp.store.update(() => {
    const cc = comp.store.getCase(comp.currentCaseId);
    if (cc) cc.modified = true;
  });
  const hint = () => {
    const api = findBoxApi(comp, obj);
    const h = q('#wf-hint');
    if (!api || !h) return;
    if (api.scale < 0.99) {
      h.textContent = `Taille affichée : ${Math.round(api.baseSize * api.scale)} px, réduite pour tenir dans la zone (demandée : ${Math.round(api.baseSize)} px).`;
    } else if (api.overflow) {
      h.textContent = 'Le texte dépasse la zone : réduisez la taille, agrandissez la bulle ou activez l\'ajustement.';
    } else h.textContent = '';
  };
  const hintSoon = () => requestAnimationFrame(() => requestAnimationFrame(hint));

  // point d'annulation AVANT la modification (une seule fois par geste)
  sec.addEventListener('mousedown', (e) => {
    if (e.target.closest('select,input,button')) { try { comp._pushHistory(); } catch (err) {} }
  });
  q('#wf-mode').addEventListener('change', (e) => {
    ensure().mode = e.target.value;
    delete obj.textLayout.margin;                               // marge par défaut du nouveau mode
    save();
  });
  q('#wf-margin').addEventListener('input', (e) => {
    ensure().margin = +e.target.value;
    q('#wf-margin-val').textContent = e.target.value;
    const api = findBoxApi(comp, obj);                          // aperçu en direct
    if (api) { api.update({ layout: resolveLayout(obj) }); hint(); }
  });
  q('#wf-margin').addEventListener('change', save);
  sec.querySelectorAll('[data-va]').forEach((b) => b.addEventListener('click', () => { ensure().vAlign = b.dataset.va; save(); }));
  q('#wf-fit').addEventListener('change', (e) => { ensure().fit = e.target.checked; save(); });
  q('#wf-clear').addEventListener('click', () => {
    obj.textHtml = stripLocalFormatting(bubbleHtml(obj));
    save();
  });

  // la taille réellement affichée peut différer de celle du curseur (ajustement automatique)
  el._wfHintSoon = hintSoon;
  if (!el._wfBound) {
    el._wfBound = true;
    ['input', 'change'].forEach((t) => el.addEventListener(t, () => { if (el._wfHintSoon) el._wfHintSoon(); }));
  }
  hintSoon();
}

function installPanel() {
  const orig = CompModule._renderProps;
  CompModule._renderProps = function () {
    const r = orig.apply(this, arguments);
    try { decoratePanel(this); } catch (e) { warn('panneau', e); }
    return r;
  };
}

// ------------------------------------------------------------
if (ENABLED) {
  installRendering();
  installEditor();
  installPanel();
  console.info('[bulles] texte de bulle : mise en forme au contour activée');
} else {
  console.info('[bulles] mode d\'origine (désactivé par ?bullesV1 ou bulles:v1)');
}
