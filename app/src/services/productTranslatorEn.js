'use strict';
/* Traduction d'une fiche produit FR → EN (anglais BRITANNIQUE, marché UK).
 *
 * Même mécanique que la traduction allemande (services/productTranslator.js) :
 * mêmes champs envoyés, même réconciliation de structure, même coupe SEO, même
 * empreinte de source. Seuls changent la consigne, le glossaire et le slug.
 *
 * Une traduction produite ici n'est JAMAIS relue : `reviewedAt` reste vide. La
 * fiche anglaise est servie (SITE_ANGLAIS=1) mais reste hors de Google tant
 * qu'une personne ne l'a pas relue (config/langues.js, services/politiqueAnglais.js). */

const base = require('./productTranslator');

/* Une notion = un mot, comme pour l'allemand. Les choix tiennent compte de ce
   qu'un acheteur britannique tape réellement :
     — « reconditioned » est le terme du commerce britannique pour une pièce
       remise en état ; « remanufactured » promet un processus industriel
       d'usine que nous ne revendiquons pas, « rebuilt » sonne bricolage ;
     — « exchange » porte l'idée du retour de l'ancienne pièce ;
     — « used » qualifie l'occasion, jamais « reconditioned ». */
const GLOSSARY_EN = [
  ['moteur reconditionné', 'reconditioned engine'],
  ['boîte de vitesses reconditionnée', 'reconditioned gearbox'],
  ['reconditionné(e)', 'reconditioned'],
  ["d'occasion (adjectif, toute pièce)", 'used'],
  ["moteur d'occasion", 'used engine'],
  ["boîte (de vitesses) d'occasion", 'used gearbox'],
  ["d'occasion contrôlé(e) / testé(e)", 'tested used'],
  ['neuf / neuve', 'new'],
  ['NE JAMAIS employer', 'remanufactured, rebuilt, refurbished (promesses différentes)'],
  ['échange standard', 'exchange unit (old part returned)'],
  ['testé sur banc / banc d’essai', 'bench-tested / test bench'],
  ['livré nu / livrée nue (sans accessoires)', 'supplied bare, without ancillaries (JAMAIS « unpackaged »)'],
  ['moteur nu', 'bare engine'],
  ['garantie 2 ans (ou 24 mois)', '2-year warranty'],
  ['boîte de transfert', 'transfer box'],
  ['boîte de vitesses', 'gearbox'],
  ['boîte automatique', 'automatic gearbox'],
  ['boîte manuelle', 'manual gearbox'],
  ['boîte à double embrayage', 'dual-clutch gearbox'],
  ['différentiel', 'differential'],
  ['pont avant', 'front differential'],
  ['pont arrière', 'rear differential'],
  ['mécatronique', 'mechatronic unit'],
  ['consigne (caution)', 'exchange surcharge'],
  ['code boîte / code moteur', 'gearbox code / engine code (laisser le CODE inchangé)'],
  ['carte grise', 'V5C logbook'],
  ['ch (chevaux)', 'hp (même nombre)'],
];

function glossaryText() {
  return GLOSSARY_EN.map(([fr, en]) => `- « ${fr} » → ${en}`).join('\n');
}

function buildSystemPrompt() {
  return [
    'Tu es traducteur professionnel FR→EN spécialisé pièces auto et moteurs/boîtes reconditionnés,',
    'pour un site e-commerce destiné au marché BRITANNIQUE et irlandais.',
    '',
    'RÈGLES STRICTES :',
    '1. Anglais BRITANNIQUE uniquement : gearbox, tyre, colour, programme, bonnet, boot, windscreen, petrol, kerb.',
    '2. Ne traduis ni ne modifie JAMAIS les valeurs techniques : codes moteur, codes boîte, références/OEM,',
    '   cylindrées, puissances en kW, dimensions, nombres, unités, prix, plaques, VIN. Recopie-les à l’identique.',
    '3. Convertis l’unité « ch » en « hp » en gardant le même nombre.',
    '4. Traduction FIDÈLE : n’invente aucune spec, n’en supprime aucune, n’ajoute aucune promesse',
    '   (délai, garantie, compatibilité) absente du français.',
    '5. Style commercial britannique naturel et SEO (les termes réellement recherchés au Royaume-Uni).',
    '6. Conserve la mise en forme (HTML, sauts de ligne, listes à puces) à l’identique.',
    '7. L’ÉTAT de la pièce doit être RESPECTÉ À LA LETTRE et rester visible dans le titre :',
    '     • « reconditionné » → « reconditioned » (jamais « new », « remanufactured » ni « rebuilt ») ;',
    '     • « occasion » → « used ». N’écris JAMAIS « reconditioned » ni « exchange » pour une pièce',
    '       d’occasion : elle n’a pas été refaite, le prétendre serait un mensonge commercial ;',
    '     • « neuf » → « new », et rien d’autre.',
    '8. Emploie TOUJOURS le terme du glossaire, jamais un synonyme.',
    '',
    'GLOSSAIRE :',
    glossaryText(),
    '',
    'SORTIE : réponds UNIQUEMENT par un JSON valide, avec EXACTEMENT les mêmes clés que l’entrée et la',
    'MÊME longueur pour chaque tableau ; valeurs traduites en anglais britannique.',
    'N’OMETS AUCUNE CLÉ, même courte ou imbriquée (en particulier `badges` avec `topLeft`,',
    '`condition` et `cards`).',
    '',
    'LONGUEURS SEO — contrainte, pas préférence :',
    '  • `seo.metaTitle` : 49 caractères MAXIMUM (le gabarit ajoute « | Autoliva » après coup).',
    '  • `seo.metaDescription` : 160 caractères MAXIMUM.',
    'Place la RÉFÉRENCE et le VÉHICULE en premier, jamais à la fin.',
  ].join('\n');
}

function userPrompt(fields) {
  return 'Traduis en anglais britannique les valeurs de ce JSON (garde EXACTEMENT les clés et la longueur des tableaux) :\n'
    + JSON.stringify(fields);
}

/** Slug anglais : le slugify du site, sans translittération particulière. */
function englishSlug(name) {
  return require('./productPublic').slugify(String(name || ''));
}

/* Mots qui disent l'état d'une pièce, par rang de promesse. Le titre anglais
   ne doit jamais promettre PLUS que le français (même règle que l'allemand,
   scripts/translate-products-de.js). */
const RANG = { occasion: 1, 'reconditionné': 2, neuf: 3 };

function etatFr(texte) {
  const t = String(texte || '').toLowerCase();
  if (/\bneu(f|ve)s?\b/.test(t)) return 'neuf';
  if (/reconditionn|échange standard|echange standard/.test(t)) return 'reconditionné';
  if (/occasion/.test(t)) return 'occasion';
  return '';
}

/* « New » qui fait partie d'un nom de modèle ou de marque, pas d'un état :
   Volkswagen New Beetle (« VW NEW » dans nos titres), tracteurs New Holland.
   Sans ce filtre, toutes les fiches New Beetle étaient refusées (13/12/2026). */
const NEW_NOM_PROPRE = /\b(?:volkswagen|vw)\s+new\b|\bnew\s+(?:beetle|holland)\b/g;

function etatEn(texte) {
  const t = String(texte || '').toLowerCase().replace(NEW_NOM_PROPRE, ' ');
  if (/\bnew\b|\bbrand[- ]new\b/.test(t)) return 'neuf';
  if (/recondition|remanufactur|rebuilt|refurbish|\bexchange\b/.test(t)) return 'reconditionné';
  if (/\bused\b|second[- ]hand/.test(t)) return 'occasion';
  return '';
}

/** Renvoie la raison du refus, ou '' si le titre anglais ne surenchérit pas. */
function etatIncoherent(en, fr) {
  const ref = etatFr((fr.badges && fr.badges.condition) || '') || etatFr(fr.name || '');
  if (!ref) return '';
  const titre = etatEn(en.name || '');
  if (!titre) return '';
  return RANG[titre] > RANG[ref] ? `titre EN « ${titre} » > état réel « ${ref} »` : '';
}

/**
 * Traduit une fiche → objet `localizations.en` prêt pour un $set.
 * `reviewedAt` reste null : la relecture est un geste humain, dans l'admin.
 */
async function translateProduct(product, { apiKey, model = 'gpt-4o-mini', now } = {}) {
  const fr = base.collectFields(product);
  if (Object.keys(fr).length === 0) throw new Error('Aucun champ à traduire');
  const enRaw = await base._impl.callOpenAI(fr, {
    apiKey, model, systemPrompt: buildSystemPrompt(), userPrompt: userPrompt(fr),
  });
  const en = base.reconcile(fr, enRaw);
  en.slug = englishSlug(en.name || product.name);
  if (en.seo) {
    en.seo.metaTitle = base.clampSeo(en.seo.metaTitle, base.MAX_META_TITRE);
    en.seo.metaDescription = base.clampSeo(en.seo.metaDescription, 160);
  }
  en.sourceHash = base.sourceHash(product);
  en.translatedAt = now || new Date();
  en.translatedBy = 'openai:' + model;
  en.reviewedAt = null;
  en.reviewedBy = '';
  return en;
}

/* Estimation de coût SANS appel : ~4 caractères par jeton, la sortie fait à
   peu près la taille de l'entrée, plus la consigne système à chaque appel.
   Tarifs par million de jetons (entrée, sortie), en dollars. */
const TARIFS = {
  'gpt-4o-mini': [0.15, 0.6],
  'gpt-4o': [2.5, 10],
};

function estimerJetons(product) {
  const entree = JSON.stringify(base.collectFields(product)).length / 4;
  const systeme = buildSystemPrompt().length / 4;
  return { entree: Math.ceil(entree + systeme), sortie: Math.ceil(entree * 1.1) };
}

function estimerCout(jetons, model = 'gpt-4o-mini') {
  const [pin, pout] = TARIFS[model] || TARIFS['gpt-4o-mini'];
  return (jetons.entree * pin + jetons.sortie * pout) / 1e6;
}

module.exports = {
  GLOSSARY_EN,
  buildSystemPrompt,
  englishSlug,
  etatFr,
  etatEn,
  etatIncoherent,
  translateProduct,
  estimerJetons,
  estimerCout,
  TARIFS,
};
