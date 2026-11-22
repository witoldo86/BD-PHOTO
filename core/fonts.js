// ============================================================
// Registre centralisé des polices disponibles.
//
// Utilisé par les 5 menus déroulants de l'application :
//   - Comp : outil texte, outil bulle, panneau Réglages bulle
//   - Planche : outil texte de page, panneau Outils texte
//
// Pour ajouter une police :
//   1. Déposer le .woff2 dans assets/fonts/
//   2. Ajouter un @font-face dans styles/fonts.css
//   3. Ajouter une ligne { value, label } ici.
//
// Convention de "value" :
//   - Nom sans espace    → 'Baveuse'
//   - Nom avec espaces   → "'Some Time Later'" (entre apostrophes)
//   - Familles système   → 'system-ui' (sans apostrophes)
// ============================================================

export const FONTS = [
  // --- Polices système (toujours disponibles) ---
  { value: 'system-ui',           label: 'Système' },
  { value: 'Arial',               label: 'Arial' },
  { value: "'Times New Roman'",   label: 'Times' },
  { value: "'Courier New'",       label: 'Courier' },
  { value: 'Georgia',             label: 'Georgia' },
  { value: 'Verdana',             label: 'Verdana' },

  // --- Polices libres de droit (BD / cartoon) ---
  { value: "'Baveuse'",            label: 'Baveuse' },
  { value: "'Bimbo JVE'",          label: 'Bimbo JVE' },
  { value: "'Hand Drawn Shapes'",  label: 'Hand Drawn Shapes' },
  { value: "'Retro Gaming'",       label: 'Retro Gaming' },
  { value: "'Ruthless Sketch'",    label: 'Ruthless Sketch' },
  { value: "'Some Time Later'",    label: 'Some Time Later' },
  { value: "'Tovari Sans'",        label: 'Tovari Sans' },
];

// Construit le HTML d'un menu <select> de polices.
// currentValue : la police actuellement sélectionnée (facultatif).
export function buildFontOptionsHTML(currentValue) {
  return FONTS.map(f => {
    const isSel = (f.value === currentValue);
    return `<option value="${f.value}"${isSel ? ' selected' : ''}>${f.label}</option>`;
  }).join('');
}

// Précharge les polices custom pour éviter un flash de police
// système sur le premier affichage. Appelé au démarrage par app.js.
export function preloadFonts() {
  FONTS.forEach(f => {
    document.fonts.load(`16px ${f.value}`).catch(() => {});
  });
}