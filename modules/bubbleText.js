// ============================================================
// bubbleText.js — Texte de bulle qui épouse le contour de la forme
//
// Trois modes (obj.textLayout.mode) :
//   'frame'   : cadre libre réglable (par défaut) ; sans cadre enregistré, le plus grand
//               rectangle centré contenu dans la bulle est calculé automatiquement
//   'contour' : le texte suit la forme de la bulle
//   'rect'    : zone rectangulaire avec marge (comportement historique)
//
// Données facultatives ajoutées à une bulle (rétrocompatibles) :
//   obj.textLayout = { mode, margin, vAlign, fit, frame }
//   obj.textStyle.align accepte aussi 'justify'
//
// Ce module ne dépend d'aucun autre module de l'application.
// ============================================================

export const MODES = ['frame', 'contour', 'rect'];
export const FIT_MIN_SCALE = 0.3;
const SVG_NS = 'http://www.w3.org/2000/svg';

// ------------------------------------------------------------
// Texte riche : nettoyage (liste blanche)
// ------------------------------------------------------------
const OK_TAGS = new Set(['B', 'STRONG', 'I', 'EM', 'U', 'BR', 'SPAN', 'P', 'DIV', 'FONT']);
const DROP_TAGS = new Set(['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'MATH', 'LINK', 'META']);
const OK_STYLES = ['color', 'background-color', 'font-family', 'font-size', 'font-weight',
  'font-style', 'text-decoration', 'letter-spacing', 'line-height', 'text-align'];
const OK_FONT_ATTRS = ['color', 'face', 'size'];

function cleanNode(node) {
  for (const child of [...node.childNodes]) {
    if (child.nodeType === 3) continue;
    if (child.nodeType !== 1) { child.remove(); continue; }
    const tag = child.tagName.toUpperCase();
    if (DROP_TAGS.has(tag)) { child.remove(); continue; }
    cleanNode(child);                                   // d'abord les enfants
    if (!OK_TAGS.has(tag)) { child.replaceWith(...child.childNodes); continue; }
    const kept = [];
    for (const prop of OK_STYLES) {
      const v = child.style.getPropertyValue(prop);
      if (v) kept.push(prop + ': ' + v);
    }
    const fontAttrs = tag === 'FONT'
      ? OK_FONT_ATTRS.filter((a) => child.hasAttribute(a)).map((a) => [a, child.getAttribute(a)])
      : [];
    for (const a of [...child.attributes]) child.removeAttribute(a.name);
    fontAttrs.forEach(([a, v]) => child.setAttribute(a, v));
    if (kept.length) child.setAttribute('style', kept.join('; '));
  }
}

/** HTML riche → HTML sûr (aucun script, aucun gestionnaire d'événement). */
export function sanitizeRich(html) {
  const tpl = document.createElement('template');      // document inerte
  tpl.innerHTML = String(html == null ? '' : html);
  cleanNode(tpl.content);
  const box = document.createElement('div');
  box.appendChild(tpl.content);
  return box.innerHTML;
}

export function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Contenu HTML d'une bulle (texte riche nettoyé, sinon texte brut). */
export function bubbleHtml(obj) {
  if (obj.textHtml && String(obj.textHtml).trim()) return sanitizeRich(obj.textHtml);
  return escapeHtml(obj.text || '').replace(/\n/g, '<br>');
}

// ------------------------------------------------------------
// Réglages avec valeurs par défaut
// ------------------------------------------------------------
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

export function clampFrame(f) {
  const w = clamp(f.w, 0.15, 1), h = clamp(f.h, 0.15, 1);
  return { x: clamp(f.x, 0, 1 - w), y: clamp(f.y, 0, 1 - h), w, h };
}

export const DEFAULT_FRAME = Object.freeze({ x: 0.12, y: 0.18, w: 0.76, h: 0.64 });

export function resolveLayout(obj) {
  const raw = obj.textLayout || {};
  const mode = MODES.includes(raw.mode) ? raw.mode : 'frame';
  const minSide = Math.max(10, Math.min(obj.w, obj.h));
  const dflt = mode === 'rect' ? Math.round(minSide * 0.18) : (mode === 'frame' ? 6 : 10);
  const margin = clamp(Number.isFinite(raw.margin) ? raw.margin : dflt, 0, Math.max(0, minSide / 2 - 6));
  const vAlign = ['top', 'middle', 'bottom'].includes(raw.vAlign) ? raw.vAlign : 'middle';
  const f = raw.frame;
  const okFrame = f && [f.x, f.y, f.w, f.h].every(Number.isFinite);
  return {
    mode, margin, vAlign,
    fit: raw.fit !== false,
    frame: okFrame ? clampFrame(f) : null          // null : cadre calculé automatiquement
  };
}

export function resolveStyle(obj) {
  const ts = obj.textStyle || {};
  return {
    fontFamily: ts.fontFamily || 'system-ui',
    fontSize: Number.isFinite(ts.fontSize) ? ts.fontSize : 16,
    color: ts.color || '#1e1e2e',
    bold: !!ts.bold, italic: !!ts.italic, underline: !!ts.underline,
    align: ['left', 'center', 'right', 'justify'].includes(ts.align) ? ts.align : 'center',
    lineHeight: Number.isFinite(ts.lineHeight) ? ts.lineHeight : 1.25,
    letterSpacing: Number.isFinite(ts.letterSpacing) ? ts.letterSpacing : 0
  };
}

// ------------------------------------------------------------
// Géométrie : contour → largeur utilisable à chaque hauteur
// ------------------------------------------------------------
let _probeSvg = null;
const _polyCache = new Map();

/** Échantillonne un tracé SVG (attribut d) en polygone [[x,y],…]. */
export function samplePath(d, step = 2) {
  const key = d + '|' + step;
  if (_polyCache.has(key)) return _polyCache.get(key);
  if (!_probeSvg || !_probeSvg.isConnected) {
    _probeSvg = document.createElementNS(SVG_NS, 'svg');
    _probeSvg.setAttribute('width', 0);
    _probeSvg.setAttribute('height', 0);
    _probeSvg.style.cssText = 'position:absolute;left:-9999px;top:0;visibility:hidden;pointer-events:none';
    document.body.appendChild(_probeSvg);
  }
  const p = document.createElementNS(SVG_NS, 'path');
  p.setAttribute('d', d);
  _probeSvg.appendChild(p);
  let pts = [];
  try {
    const len = p.getTotalLength();
    const n = Math.min(600, Math.max(48, Math.ceil(len / step)));
    for (let i = 0; i < n; i++) {
      const q = p.getPointAtLength(len * i / n);
      pts.push([q.x, q.y]);
    }
  } catch (e) { pts = []; }
  p.remove();
  if (_polyCache.size > 150) _polyCache.clear();
  _polyCache.set(key, pts);
  return pts;
}

/**
 * Pour chaque ordonnée y : intervalle intérieur [gauche, droite] contenant le centre,
 * marge déduite. Si le centre est hors de la forme (creux d'un nuage, entre deux
 * pointes d'étoile) ou si la place est trop étroite : la ligne est « fermée ».
 */
export function computeSpans(poly, w, h, margin, minWidth, stepY = 2) {
  const cx = w / 2;
  const ys = [], L = [], R = [];
  for (let y = 0; y <= h + 0.001; y += stepY) {
    const xs = [];
    for (let i = 0; i < poly.length; i++) {
      const [ax, ay] = poly[i], [bx, by] = poly[(i + 1) % poly.length];
      if ((ay <= y && by > y) || (by <= y && ay > y)) xs.push(ax + (y - ay) * (bx - ax) / (by - ay));
    }
    xs.sort((a, b) => a - b);
    let best = null;
    for (let i = 0; i + 1 < xs.length; i += 2) {
      if (xs[i] <= cx && cx <= xs[i + 1]) { best = [xs[i], xs[i + 1]]; break; }
    }
    let l = cx, r = cx;
    if (best) {
      l = Math.max(0, best[0] + margin);
      r = Math.min(w, best[1] - margin);
      if (r - l < minWidth) { l = r = cx; }
    }
    ys.push(y); L.push(l); R.push(r);
  }
  return { ys, L, R };
}

/** Plus grand rectangle centré contenu dans le contour, en fractions de la bulle. */
export function inscribedFrame(poly, w, h, margin = 0) {
  if (!poly.length) return { ...DEFAULT_FRAME };
  const { ys, L, R } = computeSpans(poly, w, h, 0, 0, 2);
  const cx = w / 2, cy = h / 2;
  const half = (y) => {
    const i = Math.max(0, Math.min(ys.length - 1, Math.round(y / 2)));
    return Math.min(cx - L[i], R[i] - cx);
  };
  let a = half(cy), best = null;
  for (let b = 2; b <= h / 2; b += 2) {
    a = Math.min(a, half(cy - b), half(cy + b));
    if (a <= 2) break;
    if (!best || a * b > best.a * best.b) best = { a, b };
  }
  if (!best) return { ...DEFAULT_FRAME };
  const m = Math.max(0, Math.min(margin, best.a - 6, best.b - 6));
  return clampFrame({
    x: (cx - best.a + m) / w, y: (cy - best.b + m) / h,
    w: (2 * best.a - 2 * m) / w, h: (2 * best.b - 2 * m) / h
  });
}

/** Cadre réellement utilisé : celui de la bulle, sinon le cadre automatique. */
export function effectiveFrame(layout, w, h, d) {
  if (layout.frame) return layout.frame;
  return inscribedFrame(samplePath(d || `M0,0 L${w},0 L${w},${h} L0,${h} Z`), w, h, layout.margin);
}

/** Largeur (px) du mot le plus long, à la police donnée. */
function longestWord(text, style, size, probe) {
  const words = String(text || '').split(/\s+/).filter(Boolean);
  probe.style.fontFamily = style.fontFamily + ', sans-serif';
  probe.style.fontSize = size + 'px';
  probe.style.fontWeight = style.bold ? '700' : '400';
  let max = 0;
  for (const w of words) { probe.textContent = w; max = Math.max(max, probe.getBoundingClientRect().width); }
  return max;
}

// ------------------------------------------------------------
// Taille de police : mise à l'échelle (texte riche compris)
// ------------------------------------------------------------
function restoreSizes(root) {
  root.querySelectorAll('[data-bt-fs]').forEach((el) => {
    el.style.fontSize = el.dataset.btFs + 'px';
    delete el.dataset.btFs;
  });
}

function applyScale(text, baseSize, k) {
  text.style.fontSize = (baseSize * k) + 'px';
  text.querySelectorAll('*').forEach((el) => {
    const fs = el.style && el.style.fontSize;
    if (!fs || !fs.endsWith('px')) return;
    if (!el.dataset.btFs) el.dataset.btFs = parseFloat(fs);
    el.style.fontSize = (parseFloat(el.dataset.btFs) * k) + 'px';
  });
}

// ------------------------------------------------------------
// Boîte de texte
// ------------------------------------------------------------
/**
 * @param {object} o
 *   w, h        dimensions de la bulle (px, repère local)
 *   d           tracé SVG de la silhouette (repère local), null → rectangle
 *   layout      résultat de resolveLayout()
 *   style       résultat de resolveStyle()
 *   html        contenu HTML (déjà nettoyé)
 *   editable    true : pas de réduction automatique, débordement visible
 * @returns {{root, text, update, relayout, overflow, scale}}
 */
export function createTextBox(o) {
  const api = {
    w: o.w, h: o.h,
    d: o.d || `M0,0 L${o.w},0 L${o.w},${o.h} L0,${o.h} Z`,
    layout: o.layout, style: o.style, editable: !!o.editable,
    overflow: false, scale: 1
  };

  const root = document.createElement('div');
  root.className = 'bt-root';
  root.style.cssText = `position:relative;box-sizing:border-box;width:${api.w}px;height:${api.h}px;`;
  root.style.overflow = api.editable ? 'visible' : 'hidden';

  const fl = document.createElement('div');
  const fr = document.createElement('div');
  [fl, fr].forEach((f) => { f.className = 'bt-float'; f.style.pointerEvents = 'none'; });
  const text = document.createElement('div');
  text.className = 'bt-text';
  text.innerHTML = o.html || '';
  root.append(fl, fr, text);

  // sonde de mesure (mot le plus long)
  const probe = document.createElement('span');
  probe.style.cssText = 'position:absolute;visibility:hidden;white-space:nowrap;pointer-events:none;left:0;top:-9999px';
  root.appendChild(probe);

  let region = { top: 0, availH: api.h };

  function applyStyle() {
    const s = api.style;
    // Style de base porté par le CONTENEUR : le bloc de texte en hérite. Le panneau de droite
    // de Comp modifie ce conteneur pour l'aperçu en direct des curseurs.
    root.style.fontFamily = s.fontFamily + ', sans-serif';
    root.style.fontSize = s.fontSize + 'px';
    root.style.color = s.color;
    root.style.fontWeight = s.bold ? '700' : '400';
    root.style.fontStyle = s.italic ? 'italic' : 'normal';
    root.style.textDecoration = s.underline ? 'underline' : 'none';
    root.style.textAlign = s.align;
    root.style.lineHeight = String(s.lineHeight);
    root.style.letterSpacing = s.letterSpacing + 'px';
    text.style.textDecoration = 'inherit';     // le cadre libre est positionné de façon absolue
    text.style.whiteSpace = 'pre-wrap';
    text.style.overflowWrap = 'normal';        // une ligne descend plutôt que de couper un mot
    text.style.wordBreak = 'normal';
    text.style.boxSizing = 'border-box';
  }

  function floatsFor(mode) {
    const show = mode === 'contour';
    fl.style.display = fr.style.display = show ? 'block' : 'none';
    if (!show) return;
    const L = api.layout;
    const poly = samplePath(api.d);
    const minW = Math.max(30, api.style.fontSize * 2,
      longestWord(text.textContent, api.style, api.style.fontSize, probe) + 4);
    const { ys, L: lefts, R: rights } = computeSpans(poly, api.w, api.h, L.margin, minW);
    const lw = Math.max(0, ...lefts);
    const rw = Math.max(0, ...rights.map((r) => api.w - r));
    const lp = ['0px 0px', ...ys.map((y, i) => `${lefts[i].toFixed(1)}px ${y.toFixed(1)}px`), `0px ${api.h}px`].join(',');
    const rp = [`${rw}px 0px`, ...ys.map((y, i) => `${(rw - (api.w - rights[i])).toFixed(1)}px ${y.toFixed(1)}px`), `${rw}px ${api.h}px`].join(',');
    fl.style.cssText = `float:left;width:${lw}px;height:${api.h}px;shape-outside:polygon(${lp});pointer-events:none`;
    fr.style.cssText = `float:right;width:${rw}px;height:${api.h}px;shape-outside:polygon(${rp});pointer-events:none`;
  }

  function applyRegion() {
    const L = api.layout;
    if (L.mode === 'frame') {
      const f = api.frame = effectiveFrame(L, api.w, api.h, api.d);
      text.style.position = 'absolute';
      text.style.left = (f.x * api.w) + 'px';
      text.style.width = (f.w * api.w) + 'px';
      text.style.padding = '0';
      region = { top: f.y * api.h, availH: f.h * api.h, left: f.x * api.w };
    } else {
      text.style.position = 'static';
      text.style.left = 'auto';
      text.style.width = 'auto';
      text.style.padding = L.mode === 'rect' ? `0 ${L.margin}px` : '0';
      region = { top: L.margin, availH: Math.max(10, api.h - 2 * L.margin) };
    }
    text.style.paddingTop = region.top + 'px';
    if (L.mode === 'frame') text.style.top = '0px';
  }

  function measure() {
    return text.scrollHeight - parseFloat(text.style.paddingTop || 0);
  }

  function relayout() {
    const L = api.layout;
    restoreSizes(text);
    text.style.fontSize = '';                                  // hérite du conteneur
    const base = parseFloat(root.style.fontSize) || api.style.fontSize;
    let scale = 1;
    text.style.paddingTop = region.top + 'px';

    // 1) réduction automatique pour que le texte tienne
    if (L.fit && !api.editable && measure() > region.availH + 0.5) {
      let lo = FIT_MIN_SCALE, hi = 1;
      applyScale(text, base, lo);
      if (measure() <= region.availH + 0.5) {
        for (let i = 0; i < 7; i++) {
          const mid = (lo + hi) / 2;
          applyScale(text, base, mid);
          if (measure() <= region.availH + 0.5) lo = mid; else hi = mid;
        }
      }
      scale = lo;
      applyScale(text, base, scale);
    }

    // 2) alignement vertical (la coupe des lignes dépend de la hauteur : 3 passes)
    for (let k = 0; k < 3; k++) {
      text.style.paddingTop = region.top + 'px';
      const ch = measure();
      let off = 0;
      if (L.vAlign === 'middle') off = (region.availH - ch) / 2;
      else if (L.vAlign === 'bottom') off = region.availH - ch;
      text.style.paddingTop = (region.top + Math.max(0, off)) + 'px';
    }
    api.scale = scale;
    api.baseSize = base;
    api.overflow = measure() > region.availH + 0.5;
    return api;
  }

  function update(patch = {}) {
    if (patch.layout) api.layout = patch.layout;
    if (patch.style) api.style = patch.style;
    if (patch.d) api.d = patch.d;
    applyStyle();
    applyRegion();
    floatsFor(api.layout.mode);
    const res = relayout();
    lastSig = root.style.cssText;
    return res;
  }

  // Le panneau de droite de Comp règle le style en modifiant directement le conteneur :
  // on refait la mise en page (réduction, centrage) au fil des changements.
  let lastSig = '';
  let raf = 0;
  const mo = new MutationObserver(() => {
    if (root.style.cssText === lastSig) return;       // nos propres écritures
    lastSig = root.style.cssText;
    if (raf) return;
    raf = requestAnimationFrame(() => { raf = 0; if (root.isConnected) api.relayout(); });
  });
  mo.observe(root, { attributes: true, attributeFilter: ['style'] });

  Object.assign(api, { root, text, update, relayout });
  root._bt = api;                                     // accès pour le panneau (taille réellement affichée)
  update();
  return api;
}

/** Calcule la mise en page de façon synchrone, hors écran (utile hors du DOM visible). */
export function layoutOffscreen(box) {
  const stage = document.createElement('div');
  stage.style.cssText = 'position:fixed;left:-20000px;top:0;visibility:hidden;pointer-events:none';
  const parent = box.root.parentNode;
  stage.appendChild(box.root);
  document.body.appendChild(stage);
  box.update();
  box.root.remove();
  stage.remove();
  if (parent) parent.appendChild(box.root);
  return box;
}

/** Tracé de la silhouette d'une bulle déjà dessinée : premier tracé de remplissage du groupe. */
export function findBodyD(g) {
  const paths = [...g.children].filter((n) => n.tagName && n.tagName.toLowerCase() === 'path');
  const fill = paths.find((p) => p.getAttribute('stroke') === 'none') || paths[0];
  return fill ? fill.getAttribute('d') : null;
}

/** Retire les styles locaux (tailles, couleurs, gras…) : seul le style de base de la bulle reste. */
export function stripLocalFormatting(html) {
  const tpl = document.createElement('template');
  tpl.innerHTML = sanitizeRich(html);
  const unwrap = new Set(['B', 'STRONG', 'I', 'EM', 'U', 'FONT']);
  const walk = (node) => {
    for (const c of [...node.childNodes]) {
      if (c.nodeType !== 1) continue;
      walk(c);
      if (unwrap.has(c.tagName)) { c.replaceWith(...c.childNodes); continue; }
      c.removeAttribute('style');
      if (c.tagName === 'SPAN') c.replaceWith(...c.childNodes);
    }
  };
  walk(tpl.content);
  const box = document.createElement('div');
  box.appendChild(tpl.content);
  return box.innerHTML;
}
