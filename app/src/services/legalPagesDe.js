'use strict';

/* Pages légales ALLEMANDES, écrites dans le dépôt (30/11/2026).
 *
 * Pourquoi pas en base, comme le français : la version allemande n'existait
 * qu'en base, produite par une traduction automatique (scripts/translate-legal-
 * de.js) du texte français de SEPTEMBRE. L'admin ne sait pas l'éditer ; le
 * français a été corrigé le 25/09 (identité, hébergeur, téléphone, plateforme
 * RLL fermée), l'allemand jamais. En ligne, l'Impressum et les AGB citaient donc
 * carpartsfrance.fr, Hostinger, « Bureau 3 », un numéro qui ne sonne nulle part
 * et la plateforme européenne de règlement des litiges, fermée le 20/07/2025.
 *
 * Ces textes-ci sont relus et versionnés. Ils ne sont PAS une traduction mot à
 * mot : la Widerrufsbelehrung et le Muster-Widerrufsformular suivent le modèle
 * légal allemand (Anlage 1 et 2 zu Art. 246a § 1 EGBGB), l'Impressum les
 * mentions du § 5 DDG, la Datenschutzerklärung l'art. 13 RGPD. Les faits
 * commerciaux (adresse de retour, frais de retour, exclusions, consigne,
 * garanties, médiateur) sont ceux des CGV françaises validées par Killian.
 *
 * Format : texte brut (rendu comme le français, renderContentHtml) ; la
 * première ligne est le titre, la suite le contenu. Ils passent DEVANT la
 * traduction en base, qui ne sert plus que pour une page absente d'ici.
 *
 * Pour modifier un texte : éditer src/content/legal-de/<slug>.txt et changer
 * MIS_A_JOUR (la date « Zuletzt aktualisiert » des pages).
 */

const fs = require('fs');
const path = require('path');

const DOSSIER = path.join(__dirname, '..', 'content', 'legal-de');
const MIS_A_JOUR = new Date('2026-11-30T00:00:00Z');

function lire() {
  const pages = new Map();
  let fichiers = [];
  try { fichiers = fs.readdirSync(DOSSIER).filter((f) => f.endsWith('.txt')); } catch (_) { return pages; }
  for (const f of fichiers) {
    const brut = fs.readFileSync(path.join(DOSSIER, f), 'utf8').replace(/\r\n?/g, '\n');
    const [titre, ...reste] = brut.split('\n');
    const contenu = reste.join('\n').replace(/^\n+/, '').replace(/\s+$/, '');
    if (!titre.trim() || !contenu) continue;
    pages.set(f.slice(0, -'.txt'.length), { title: titre.trim(), content: contenu, updatedAt: MIS_A_JOUR });
  }
  return pages;
}

const PAGES = lire();

/** Texte allemand du dépôt pour cette page légale, ou null. */
function texteDe(slug) {
  const p = PAGES.get(String(slug || '').trim().toLowerCase());
  return p ? { ...p } : null;
}

module.exports = { texteDe, slugs: () => [...PAGES.keys()].sort(), MIS_A_JOUR };
