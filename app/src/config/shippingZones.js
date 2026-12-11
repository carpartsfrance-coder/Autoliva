'use strict';

/**
 * Zones de livraison — frais de port par destination.
 *
 * 5 zones fixes, résolues automatiquement depuis l'adresse (pays + code postal) :
 *   - metropole     : France métropolitaine (défaut)
 *   - corse         : Corse (codes postaux 20xxx)
 *   - domtom        : DOM-TOM / COM (codes postaux 97xxx / 98xxx)
 *   - europe        : Europe (UE + AELE + proches)
 *   - international : reste du monde
 *
 * Le tarif réel par zone est porté par chaque classe d'expédition
 * (ShippingClass.zonePricesCents). Ici on ne fait QUE résoudre la zone.
 */

const ZONES = [
  { id: 'metropole', label: 'France métropolitaine' },
  { id: 'corse', label: 'Corse' },
  { id: 'domtom', label: 'DOM-TOM' },
  { id: 'europe', label: 'Europe' },
  /* Grande-Bretagne seule : l'Irlande du Nord (BT…) reste en zone Europe. Sans
     prix propre, la zone retombe sur le prix Europe (shippingPricing). */
  { id: 'royaumeuni', label: 'Royaume-Uni (hors Irlande du Nord)' },
  { id: 'international', label: 'International' },
];

const ZONE_IDS = ZONES.map((z) => z.id);
const ZONE_LABEL = ZONES.reduce((acc, z) => { acc[z.id] = z.label; return acc; }, {});

// Europe = UE + AELE + voisins proches (codes ISO alpha-2). Sert à la LIVRAISON.
const EUROPE_COUNTRY_CODES = new Set([
  'ES', 'PT', 'IT', 'DE', 'BE', 'NL', 'LU', 'AT', 'IE', 'DK', 'SE', 'FI',
  'PL', 'CZ', 'SK', 'HU', 'RO', 'BG', 'HR', 'SI', 'EE', 'LV', 'LT', 'GR',
  'CY', 'MT', 'CH', 'NO', 'GB', 'MC', 'AD', 'LI', 'SM', 'IS',
]);

// UE au sens TVA = les 27 États membres MOINS la France (vendeur FR). À NE PAS
// confondre avec EUROPE_COUNTRY_CODES (livraison) qui inclut CH/NO/GB/MC/AD/LI/SM/IS
// — ces pays ne sont PAS dans l'UE-TVA, donc PAS éligibles à l'autoliquidation.
// (La Grèce a le code ISO 'GR' ; son préfixe TVA 'EL' est géré dans viesValidator.)
const EU_VAT_COUNTRY_CODES = new Set([
  'AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'DE', 'GR', 'HU',
  'IE', 'IT', 'LV', 'LT', 'LU', 'MT', 'NL', 'PL', 'PT', 'RO', 'SK', 'SI',
  'ES', 'SE',
]);

/** true si le pays (code ou libellé) est un État membre UE AUTRE que la France. */
function isEuVatCountry(country) {
  return EU_VAT_COUNTRY_CODES.has(normalizeCountryCode(country));
}

// Libellés FR/EN/local fréquents → code ISO alpha-2.
const COUNTRY_NAME_TO_CODE = {
  france: 'FR', 'francia': 'FR', frankreich: 'FR',
  espagne: 'ES', spain: 'ES', 'españa': 'ES', espana: 'ES',
  belgique: 'BE', belgium: 'BE', 'belgië': 'BE', belgie: 'BE',
  allemagne: 'DE', germany: 'DE', deutschland: 'DE',
  italie: 'IT', italy: 'IT', italia: 'IT',
  portugal: 'PT',
  'pays-bas': 'NL', netherlands: 'NL', nederland: 'NL', 'pays bas': 'NL',
  luxembourg: 'LU',
  suisse: 'CH', switzerland: 'CH', schweiz: 'CH',
  autriche: 'AT', austria: 'AT',
  irlande: 'IE', ireland: 'IE',
  'royaume-uni': 'GB', 'royaume uni': 'GB', 'united kingdom': 'GB', angleterre: 'GB', uk: 'GB',
  monaco: 'MC', andorre: 'AD', andorra: 'AD',
  pologne: 'PL', poland: 'PL',
  danemark: 'DK', suede: 'SE', 'suède': 'SE', finlande: 'FI', norvege: 'NO', 'norvège': 'NO',
  'republique tcheque': 'CZ', 'république tchèque': 'CZ', slovaquie: 'SK', hongrie: 'HU',
  roumanie: 'RO', bulgarie: 'BG', croatie: 'HR', slovenie: 'SI', 'slovénie': 'SI',
  grece: 'GR', 'grèce': 'GR', malte: 'MT', chypre: 'CY',
};

// Territoires français reconnus par leur NOM (si le client choisit « La Réunion »
// plutôt que « France » dans le menu) → zone DOM-TOM directement.
const DOMTOM_NAME_KEYS = new Set([
  'guadeloupe', 'martinique', 'guyane', 'guyane francaise', 'la reunion', 'reunion',
  'mayotte', 'saint-pierre-et-miquelon', 'saint pierre et miquelon', 'saint-barthelemy',
  'saint barthelemy', 'saint-martin', 'saint martin', 'wallis-et-futuna', 'wallis et futuna',
  'nouvelle-caledonie', 'nouvelle caledonie', 'polynesie francaise', 'polynesie',
]);

/** Normalise un libellé pour comparaison : sans accents, minuscules, espaces compactés. */
function normName(s) {
  return String(s == null ? '' : s)
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/** Options du menu déroulant « Pays » au checkout (valeurs propres → zones fiables). */
const COUNTRY_OPTIONS = [
  { group: 'France & Outre-mer', items: [
    { value: 'France', label: 'France métropolitaine' },
    { value: 'Corse', label: 'Corse' },
    { value: 'Guadeloupe', label: 'Guadeloupe' },
    { value: 'Martinique', label: 'Martinique' },
    { value: 'Guyane', label: 'Guyane' },
    { value: 'La Réunion', label: 'La Réunion' },
    { value: 'Mayotte', label: 'Mayotte' },
  ] },
  { group: 'Europe', items: [
    { value: 'Espagne', label: 'Espagne' },
    { value: 'Belgique', label: 'Belgique' },
    { value: 'Allemagne', label: 'Allemagne' },
    { value: 'Italie', label: 'Italie' },
    { value: 'Portugal', label: 'Portugal' },
    { value: 'Pays-Bas', label: 'Pays-Bas' },
    { value: 'Luxembourg', label: 'Luxembourg' },
    { value: 'Suisse', label: 'Suisse' },
    { value: 'Autriche', label: 'Autriche' },
    { value: 'Irlande', label: 'Irlande' },
  ] },
  { group: 'International', items: [
    { value: 'Autre', label: 'Autre pays (international)' },
  ] },
];

/* Libellés allemands du menu « Pays ».
 *
 * La VALEUR reste le libellé français : c'est la clé de la zone de livraison,
 * elle est stockée sur les commandes et lue par la tarification. Seul
 * l'AFFICHAGE change — un acheteur allemand cherchait « Deutschland » et
 * devait le trouver sous « Allemagne », après sept départements français. */
const ETIQUETTES_DE = {
  'France': 'Frankreich (Festland)', 'Corse': 'Korsika', 'Guadeloupe': 'Guadeloupe',
  'Martinique': 'Martinique', 'Guyane': 'Französisch-Guayana', 'La Réunion': 'La Réunion',
  'Mayotte': 'Mayotte', 'Espagne': 'Spanien', 'Belgique': 'Belgien', 'Allemagne': 'Deutschland',
  'Italie': 'Italien', 'Portugal': 'Portugal', 'Pays-Bas': 'Niederlande',
  'Luxembourg': 'Luxemburg', 'Suisse': 'Schweiz', 'Autriche': 'Österreich',
  'Irlande': 'Irland', 'Autre': 'Anderes Land (international)',
};
const GROUPES_DE = {
  'France & Outre-mer': 'Frankreich & Überseegebiete',
  'Europe': 'Europa',
  'International': 'International',
};
/* Un visiteur allemand livre chez lui neuf fois sur dix : son pays passe en
   tête plutôt qu'au dixième rang derrière la Corse et Mayotte. */
const TETE_DE_LISTE_DE = ['Allemagne', 'Autriche', 'Suisse'];

/* Libellés anglais (britanniques). Le Royaume-Uni n'est PAS dans la liste
   française : il n'apparaît que pour un visiteur anglais, en tête, avec
   l'Irlande. Sa valeur « Royaume-Uni » se résout en GB (zone Europe). */
const ETIQUETTES_EN = {
  'France': 'France (mainland)', 'Corse': 'Corsica', 'Guadeloupe': 'Guadeloupe',
  'Martinique': 'Martinique', 'Guyane': 'French Guiana', 'La Réunion': 'Réunion',
  'Mayotte': 'Mayotte', 'Espagne': 'Spain', 'Belgique': 'Belgium', 'Allemagne': 'Germany',
  'Italie': 'Italy', 'Portugal': 'Portugal', 'Pays-Bas': 'Netherlands',
  'Luxembourg': 'Luxembourg', 'Suisse': 'Switzerland', 'Autriche': 'Austria',
  'Irlande': 'Ireland', 'Royaume-Uni': 'United Kingdom', 'Autre': 'Other country (international)',
};
const GROUPES_EN = {
  'France & Outre-mer': 'France & overseas territories',
  'Europe': 'Europe',
  'International': 'International',
};
const TETE_DE_LISTE_EN = ['Royaume-Uni', 'Irlande'];

function countryOptionsEn() {
  const tete = [{ value: 'Royaume-Uni', label: ETIQUETTES_EN['Royaume-Uni'] }];
  const groupes = COUNTRY_OPTIONS.map((g) => ({
    group: GROUPES_EN[g.group] || g.group,
    items: g.items
      .filter((it) => {
        if (!TETE_DE_LISTE_EN.includes(it.value)) return true;
        tete.push({ value: it.value, label: ETIQUETTES_EN[it.value] || it.label });
        return false;
      })
      .map((it) => ({ value: it.value, label: ETIQUETTES_EN[it.value] || it.label })),
  })).filter((g) => g.items.length);
  return [{ group: 'Delivery', items: tete }].concat(groupes);
}

/** Options « Pays » adaptées à la langue de navigation. */
function countryOptionsFor(lang) {
  if (lang === 'en') return countryOptionsEn();
  if (lang !== 'de') return COUNTRY_OPTIONS;

  const tete = [];
  const groupes = COUNTRY_OPTIONS.map((g) => ({
    group: GROUPES_DE[g.group] || g.group,
    items: g.items
      .filter((it) => {
        if (!TETE_DE_LISTE_DE.includes(it.value)) return true;
        tete.push({ value: it.value, label: ETIQUETTES_DE[it.value] || it.label });
        return false;
      })
      .map((it) => ({ value: it.value, label: ETIQUETTES_DE[it.value] || it.label })),
  })).filter((g) => g.items.length);

  tete.sort((a, b) => TETE_DE_LISTE_DE.indexOf(a.value) - TETE_DE_LISTE_DE.indexOf(b.value));
  return [{ group: 'Lieferung', items: tete }].concat(groupes);
}

/* Pays affiché dans une ADRESSE (paiement, pages commande) pour un client
   allemand. La valeur stockée reste le libellé français (« Allemagne ») : c'est
   la clé de zone. Sans cette table, la confirmation allemande affichait
   « 10115 Berlin • Allemagne ». « (Festland) » ne sert qu'au menu. */
const ADRESSE_DE = { ...ETIQUETTES_DE, 'France': 'Frankreich', 'Autre': 'Anderes Land' };
const ADRESSE_EN = { ...ETIQUETTES_EN, 'France': 'France', 'Autre': 'Other country' };
const VALEUR_PAR_CODE = COUNTRY_OPTIONS
  .reduce((acc, g) => acc.concat(g.items), [])
  .reduce((acc, it) => {
    const code = normalizeCountryCode(it.value);
    if (code && !acc[code]) acc[code] = it.value;
    return acc;
  }, {});

/** Libellé d'un pays d'adresse dans la langue demandée (le français est rendu tel quel). */
function countryLabelFor(country, lang) {
  const valeur = String(country == null ? '' : country).trim();
  const table = lang === 'de' ? ADRESSE_DE : (lang === 'en' ? ADRESSE_EN : null);
  if (!table || !valeur) return valeur;
  if (Object.prototype.hasOwnProperty.call(table, valeur)) return table[valeur];
  /* Valeur libre ou code ISO (« DE », « allemagne ») : on retrouve l'option. */
  const code = normalizeCountryCode(valeur);
  if (code === 'GB' && table === ADRESSE_EN) return ADRESSE_EN['Royaume-Uni'];
  const option = code ? VALEUR_PAR_CODE[code] : '';
  return option && table[option] ? table[option] : valeur;
}

/** Normalise un pays (code ou libellé libre) → code ISO alpha-2. Défaut : FR. */
function normalizeCountryCode(country) {
  const v = String(country == null ? '' : country).trim();
  if (!v) return 'FR';
  if (/^[A-Za-z]{2}$/.test(v)) return v.toUpperCase();
  const key = v
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
  return COUNTRY_NAME_TO_CODE[key] || COUNTRY_NAME_TO_CODE[v.toLowerCase()] || '';
}

/**
 * Résout la zone de livraison depuis une adresse.
 * @param {string} country  pays (code ou libellé)
 * @param {string} postalCode code postal
 * @returns {string} un id de zone (toujours valide)
 */
function resolveZone(country, postalCode) {
  // 1) Territoire reconnu par son NOM (le client a choisi « La Réunion », « Corse »…).
  const nk = normName(country);
  if (DOMTOM_NAME_KEYS.has(nk)) return 'domtom';
  if (nk === 'corse') return 'corse';

  // 2) Sinon : code pays + code postal.
  const cc = normalizeCountryCode(country);
  const pc = String(postalCode == null ? '' : postalCode).replace(/\s+/g, '');

  if (cc === 'FR') {
    if (/^9[78]\d{3}/.test(pc)) return 'domtom'; // 97xxx / 98xxx → DOM-TOM/COM
    if (/^20\d{3}/.test(pc)) return 'corse'; // 20xxx → Corse
    return 'metropole';
  }
  if (cc === 'GB' && !/^BT/i.test(pc)) return 'royaumeuni';
  if (EUROPE_COUNTRY_CODES.has(cc)) return 'europe';
  return 'international';
}

module.exports = {
  ZONES,
  ZONE_IDS,
  ZONE_LABEL,
  EUROPE_COUNTRY_CODES,
  EU_VAT_COUNTRY_CODES,
  isEuVatCountry,
  COUNTRY_OPTIONS,
  countryOptionsFor,
  countryLabelFor,
  normalizeCountryCode,
  resolveZone,
};
