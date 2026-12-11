/*
 * productListingService.js
 *
 * Service partagé qui prépare TOUTES les données nécessaires à l'affichage
 * d'une liste de produits (catalogue + filtres + pagination + facettes).
 *
 * Utilisé par :
 *   - productController.listProducts  → URL /produits
 *   - categoryController.getCategory  → URL /categorie/:slug (avec preset catégorie)
 *
 * En extraire la logique du controller permet :
 *   - DRY : 1 seule source de vérité pour la logique métier
 *   - Cohérence UX : la page catégorie a les MÊMES filtres que /produits
 *   - SEO préservé : on garde l'URL /categorie/:slug, on n'ajoute pas un redirect
 *   - Testabilité : le service ne dépend pas de res, juste de req
 *
 * Le service NE rend PAS la vue. Il retourne un payload de données
 * que les controllers passent à res.render('products/index', payload).
 */

'use strict';

const mongoose = require('mongoose');
const Product = require('../models/Product');
const Category = require('../models/Category');
const demoProducts = require('../demoProducts');
const langues = require('../config/langues');
const { rankProducts, sortRankedProducts } = require('./search');
const { buildProductPublicPath, getPublicBaseUrlFromReq } = require('./productPublic');
const { buildHreflangSet, t } = require('./i18n');
const productI18n = require('./productI18n');
const { buildSeoMediaUrl } = require('./mediaStorage');
const brand = require('../config/brand');

/**
 * Lazy require pour éviter la dépendance circulaire avec productController.
 * Au moment où prepareProductListingData() est appelée (au runtime, sur une
 * requête HTTP), les deux modules sont entièrement chargés. En revanche, faire
 * un require synchrone en haut de fichier provoquerait un cycle qui retourne
 * un module partiellement initialisé.
 */
function getProductHelpers() {
  return require('../controllers/productController');
}

const PER_PAGE = 24;

/* ── Mémo court des agrégations de facettes ───────────────────────────────
 *
 * Les compteurs « Boîtes (1 234) », la liste marques/modèles/motorisations
 * et les comptes par état parcouraient TOUT le catalogue à chaque rendu —
 * six agrégations sans index, pour un résultat qui ne change qu'à la
 * publication d'une fiche. Les robots enchaînent des dizaines de
 * combinaisons de filtres par minute sur /pieces-auto : c'était la charge
 * de fond du serveur. On garde chaque résultat dix minutes, 300 combinaisons
 * au plus (les plus anciennes sortent). Un compteur en retard de dix minutes
 * après une publication, personne ne le remarque.
 *
 * La clé sérialise les RegExp explicitement : JSON.stringify les rend en
 * `{}`, et deux catégories auraient partagé le même compteur.
 */
const MEMO_MS = 10 * 60 * 1000;
const MEMO_MAX = 300;
const memo = new Map();

function cleMemo(prefixe, objet) {
  return prefixe + ':' + JSON.stringify(objet, (k, v) => (v instanceof RegExp ? 'RegExp(' + v.toString() + ')' : v));
}

async function memoriser(cle, calcul) {
  const maintenant = Date.now();
  const entree = memo.get(cle);
  if (entree && maintenant - entree.a < MEMO_MS) return entree.valeur;
  const valeur = await calcul();
  if (memo.size >= MEMO_MAX) memo.delete(memo.keys().next().value);
  memo.set(cle, { a: maintenant, valeur });
  return valeur;
}

function viderMemo() { memo.clear(); }

/**
 * Prépare TOUT le payload nécessaire au render du template products/index.ejs.
 *
 * @param {Request} req — l'objet req Express (req.query, req.lang, req.path…)
 * @param {Object} options
 * @param {string} [options.presetCategoryName] — si fourni, force le filtre
 *   mainCategory à cette valeur (pour la page /categorie/:slug). L'utilisateur
 *   peut quand même switcher de catégorie via le filtre — on respectera son
 *   choix, c'est un override.
 * @returns {Promise<Object>} payload pour res.render
 */
/* Recherche full-text via MongoDB Atlas Search (index « product_search ») :
 * récupère DIRECTEMENT la page de résultats classés par pertinence Atlas
 * (fuzzy, pondération nom/codes, autocomplétion) en quelques dizaines de ms,
 * quel que soit le volume du catalogue. Filtres (stock/catégorie/véhicule/prix)
 * appliqués APRÈS le $search ; renvoie aussi le total.
 * Retourne null si Atlas Search est indisponible (env local / index absent) →
 * le caller bascule alors sur le moteur de classement JS (repli sûr). */
const ATLAS_SEARCH_INDEX = 'product_search';

/* ── Pourquoi ce disjoncteur existe (panne du 21/08/2026) ────────────────────
 *
 * Atlas Search est servi par un processus séparé (`mongot`) du côté du cluster.
 * Quand il devient injoignable, le `$search` ne renvoie pas une erreur : il
 * ATTEND. L'erreur observée était « Timed out connecting to localhost:28000
 * after 20000ms » — vingt secondes pendant lesquelles la requête retient une
 * connexion du pool.
 *
 * Le repli, lui, chargeait le catalogue ENTIER en mémoire pour le classer en
 * JS : 14 464 produits × ~5,5 Ko ≈ 80 Mo par recherche. Quelques recherches
 * simultanées suffisaient à saturer le pool (« Couldn't get a connection
 * within the time limit » sur TOUTES les requêtes du site, pas seulement les
 * recherches), puis la mémoire — et Render redémarrait l'instance en boucle.
 *
 * Autrement dit : le filet de sécurité coûtait plus cher que ce qu'il
 * remplaçait. Trois garde-fous, du plus grossier au plus fin :
 *   1. un interrupteur (ATLAS_SEARCH=off) actionnable depuis Render, sans
 *      déploiement, quand ça brûle ;
 *   2. ce disjoncteur : après 2 échecs, on cesse d'appeler Atlas pendant
 *      5 minutes — la casse est bornée à 2 requêtes lentes par fenêtre ;
 *   3. un plafond sur le repli (voir REPLI_MAX_PRODUITS).
 */
const DISJONCTEUR_SEUIL_ECHECS = 2;
const DISJONCTEUR_PAUSE_MS = 5 * 60 * 1000;
/* Au-delà, `$search` est abandonné côté serveur. 3 s suffisent très largement :
   la voie normale répond en quelques dizaines de ms. */
const ATLAS_TIMEOUT_MS = 3000;

/* Plafond du repli. 1 500 fiches ≈ 8 Mo : assez pour classer correctement une
   recherche réelle, assez peu pour qu'une rafale ne fasse pas tomber
   l'instance. */
const REPLI_MAX_PRODUITS = 1500;

/* Champs sur lesquels le classement JS travaille — donc les seuls qui valent
   la peine d'être préfiltrés. */
/* `compatibleReferences` et `searchSynonyms` manquaient : une référence OEM
   qui ne figure QUE dans la liste des références compatibles n'était ramenée
   par aucun des deux chemins de recherche, ni Atlas ni le repli. Le classement
   avait beau savoir la reconnaître, la fiche ne lui arrivait jamais. */
const REPLI_CHAMPS = ['name', 'sku', 'engineCode', 'brand', 'category', 'description', 'compatibleReferences', 'searchSynonyms'];
/* Sous /de, la recherche ne voyait que le français : « Getriebe » ne ramenait
   rien alors que 3 327 fiches portent ce mot dans leur version allemande. Le
   préfiltre interroge donc aussi les champs traduits. */
/* Les champs où une référence a un sens. On n'y met pas `description` : le
   motif sans séparateurs y ferait des rapprochements hasardeux. */
const REF_CHAMPS = ['name', 'sku', 'engineCode', 'compatibleReferences', 'searchSynonyms'];
/* Plaque SIV : AB-123-CD, AB 123 CD ou AB123CD. */
const PLAQUE_FR = /^[A-Za-z]{2}[\s-]?\d{3}[\s-]?[A-Za-z]{2}$/;

/* Champs traduits interrogés par le préfiltre, par langue (même raison pour
   l'anglais : « gearbox » n'existe que dans la version anglaise). */
const REPLI_CHAMPS_TRADUITS = (lang) => [`localizations.${lang}.name`, `localizations.${lang}.shortDescription`, `localizations.${lang}.description`];
const REPLI_CHAMPS_DE = REPLI_CHAMPS_TRADUITS('de');

/* Mots vides français. Sans eux, « boîte de vitesses » remontait 13 094 fiches
   sur 14 464 — le « de » matche à peu près toutes les descriptions, et le
   plafond tronquait ensuite au hasard. Les retirer rend le préfiltre utile
   plutôt que décoratif. */
const MOTS_VIDES = new Set([
  'de', 'du', 'des', 'la', 'le', 'les', 'un', 'une', 'et', 'ou', 'en',
  'au', 'aux', 'pour', 'avec', 'sur', 'par', 'dans', 'sans',
]);

/* Variantes accentuées, par lettre de base. Le catalogue est écrit avec ses
   accents (« Mécatronique », « Boîte de vitesses ») ; les clients tapent sans.
   Sans cette table, « boite » ne trouvait AUCUNE des 3 293 boîtes — un préfiltre
   qui exclut la première gamme du site est pire que pas de préfiltre. */
const VARIANTES_ACCENTS = {
  a: '[aàâäáã]', c: '[cç]', e: '[eéèêë]', i: '[iîïí]',
  n: '[nñ]', o: '[oôöóõ]', u: '[uùûüú]', y: '[yÿ]',
};

/**
 * Construit un motif insensible aux accents à partir d'un mot déjà nettoyé.
 *
 * MongoDB n'aide pas ici : la collation (`strength: 1`), qui rendrait la
 * comparaison insensible aux accents, ne s'applique PAS à `$regex`. Il faut
 * donc élargir le motif nous-mêmes, lettre par lettre.
 *
 * Le mot est d'abord décomposé en NFD puis débarrassé de ses diacritiques :
 * « boîte » et « boite » produisent ainsi le même motif, et l'un comme l'autre
 * trouvent les deux graphies.
 */
function motifSansAccent(mot) {
  const base = String(mot).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  let out = '';
  for (const c of base) {
    if (Object.prototype.hasOwnProperty.call(VARIANTES_ACCENTS, c)) out += VARIANTES_ACCENTS[c];
    else if (/[a-z0-9]/.test(c)) out += c;
    /* Tout le reste est écarté : aucun métacaractère ne peut atteindre la
       requête, donc aucun échappement à oublier. */
  }
  return out;
}

/**
 * Restreint le repli aux fiches contenant au moins un des mots cherchés.
 *
 * Les mots d'un seul caractère sont écartés : ils ne discriminent rien et
 * ramèneraient tout le catalogue — exactement ce qu'on veut éviter. Si aucun
 * mot n'est exploitable, on renvoie le filtre d'origine et c'est le plafond
 * qui protège.
 *
 * Aucun paramètre d'échappement : `motifSansAccent` ne laisse passer que
 * [a-z0-9] et les classes qu'il fabrique lui-même. Un échappement en plus
 * n'ajouterait rien et laisserait croire qu'il protège quelque chose.
 */
/* Une référence constructeur s'écrit « 0AM 325 025 D » dans le catalogue et
 * « 0am325025d » sous les doigts du client. Un `$regex` sur l'un ne trouve
 * jamais l'autre. On fabrique donc un motif qui accepte n'importe quel
 * séparateur entre deux caractères, et qui tolère la lettre O à la place du
 * zéro initial — la confusion se produit là et nulle part ailleurs.
 *
 * Réservé aux mots qui ressemblent à une référence (lettres ET chiffres, au
 * moins 5 caractères) : sur un mot ordinaire ce motif ramènerait n'importe
 * quoi, puisqu'il ignore les séparateurs.
 */
const REF_LONGUEUR_MIN = 5;

/* Référence tout en chiffres (BMW « 33107602984 », Bosch « 0470504033 ») :
   acceptée seulement à partir de 8 chiffres, et seulement quand l'appelant le
   demande. En dessous, un nombre ressemble trop à un prix ou à un kilométrage. */
const REF_CHIFFRES_SEULS_MIN = 8;

function motifReference(mot, { chiffresSeuls = false } = {}) {
  /* Volontairement sans `motifSansAccent` : celui-ci remplace chaque lettre
     par une classe accentuée, qu'on ne peut plus découper caractère par
     caractère. Une référence constructeur est de l'ASCII pur, donc un simple
     filtrage [a-z0-9] suffit — et il garantit qu'aucun métacaractère ne passe. */
  const base = String(mot)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');

  if (base.length < REF_LONGUEUR_MIN) return '';
  if (/^\d+$/.test(base)) {
    if (!chiffresSeuls || base.length < REF_CHIFFRES_SEULS_MIN) return '';
  } else if (!/[a-z]/.test(base) || !/\d/.test(base)) return '';

  const premier = base[0] === '0' || base[0] === 'o' ? '[0o]' : base[0];
  const reste = base.slice(1).split('').join('[^a-z0-9]*');

  return reste ? `${premier}[^a-z0-9]*${reste}` : premier;
}

function filtreTexteRepli(filter, searchQuery, lang) {
  const tous = String(searchQuery || '')
    .split(/[^\p{L}\p{N}]+/u)
    .filter((m) => m.length >= 2);
  /* On écarte les mots vides — SAUF s'il ne reste rien : « le » seul doit
     encore chercher quelque chose plutôt que de tout ramener. */
  const utiles = tous.filter((m) => !MOTS_VIDES.has(m.toLowerCase()));
  const mots = (utiles.length ? utiles : tous).slice(0, 6);
  if (!mots.length) return filter;

  const ou = [];
  for (const mot of mots) {
    const motif = motifSansAccent(mot);
    if (!motif) continue;
    const rx = { $regex: motif, $options: 'i' };
    for (const champ of REPLI_CHAMPS) ou.push({ [champ]: rx });
    if (langues.estCalque(lang)) for (const champ of REPLI_CHAMPS_TRADUITS(lang)) ou.push({ [champ]: rx });
  }

  /* Les motifs de référence : sur chaque mot, et sur la requête entière
     recollée (« 0am 325 025 d » et « 0am325025d » désignent la même pièce). */
  const candidatsRef = mots.slice();
  /* Le recollage part des fragments BRUTS, pas de `mots` : celui-ci écarte les
     fragments d'un seul caractère, or c'est exactement la lettre de variante
     d'une référence. « 0am 325 025 d 000 » recollé sans le « d » donne
     « 0am325025000 », qui ne correspond à aucune pièce — la fiche qui porte
     « 0AM 325 025 D 000 » restait alors introuvable. */
  const fragments = String(searchQuery || '')
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .slice(0, 10);
  if (fragments.length > 1) candidatsRef.push(fragments.join(''));
  for (const candidat of candidatsRef) {
    const motif = motifReference(candidat);
    if (!motif) continue;
    const rx = { $regex: motif, $options: 'i' };
    for (const champ of REF_CHAMPS) ou.push({ [champ]: rx });
  }
  /* Aucun mot exploitable après nettoyage → on ne restreint rien, et c'est le
     plafond qui protège. Mieux vaut un résultat large qu'un résultat vide. */
  if (!ou.length) return filter;
  /* $and pour ne pas écraser un éventuel $or déjà présent dans `filter`
     (filtres véhicule, état…). */
  return { $and: [filter, { $or: ou }] };
}

const disjoncteur = { echecs: 0, ouvertJusqua: 0 };

function atlasSearchActif() {
  /* Interrupteur d'exploitation : ATLAS_SEARCH=off sur Render coupe la voie
     Atlas sans redéployer. Lu à chaque appel, donc effectif au redémarrage
     de l'instance que Render fait de toute façon en changeant la variable. */
  if (String(process.env.ATLAS_SEARCH || '').trim().toLowerCase() === 'off') return false;
  return Date.now() >= disjoncteur.ouvertJusqua;
}

function signalerEchecAtlas() {
  disjoncteur.echecs += 1;
  if (disjoncteur.echecs >= DISJONCTEUR_SEUIL_ECHECS) {
    disjoncteur.ouvertJusqua = Date.now() + DISJONCTEUR_PAUSE_MS;
    disjoncteur.echecs = 0;
    console.warn('[search] disjoncteur OUVERT : Atlas Search ignoré pendant '
      + (DISJONCTEUR_PAUSE_MS / 60000) + ' min (repli JS plafonné).');
  }
}

function signalerSuccesAtlas() {
  if (disjoncteur.echecs) disjoncteur.echecs = 0;
}

/** Pour les tests : remet le disjoncteur à zéro. */
function reinitialiserDisjoncteur() {
  disjoncteur.echecs = 0;
  disjoncteur.ouvertJusqua = 0;
}

/**
 * Référence tapée en plusieurs morceaux (« 0AM 325 025 », « atc 450 »,
 * « 02E-927-770-AJ ») : renvoie la version recollée, sinon ''.
 *
 * Audit du 16/11/2026 (ChatGPT, vérifié en production) : « 0AM325025 »
 * trouvait 1 fiche, « 0AM 325 025 » en trouvait 758 avec des moteurs BMW 325
 * en tête ; « atc 450 » sortait un moteur Renault R9M 450 avant les boîtes
 * BMW ATC450. Atlas cherche chaque morceau séparément.
 *
 * Volontairement étroit : 2 à 6 morceaux courts (≤ 6 caractères, pas de
 * vraie phrase comme « boîte de transfert bmw »), 5 à 20 caractères une fois
 * recollée, et un bloc d'au moins 3 chiffres (ou « lettres + nombre »).
 */
function referenceRecollee(searchQuery) {
  const fragments = String(searchQuery || '').split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  if (fragments.length < 2 || fragments.length > 6) return '';
  if (fragments.some((f) => f.length > 6)) return '';
  const recollee = fragments.join('');
  if (recollee.length < 5 || recollee.length > 20) return '';
  /* Un vrai bloc de chiffres (« 325 », « 450 », « 927 ») dans un des morceaux,
     ou le cas « lettres + nombre » (« atc 450 », « dq 200 »). Exclut les
     recherches descriptives à petits chiffres (« golf 7 1.6 », « x3 2.0d »),
     que la passe stricte aurait réduites à la seule phrase exacte. */
  const blocChiffres = fragments.some((f) => /\d{3,}/.test(f));
  const lettresNombre = fragments.length === 2
    && fragments.some((f) => /^[A-Za-z]{1,4}$/.test(f))
    && fragments.some((f) => /^\d{2,}$/.test(f));
  if (!blocChiffres && !lettresNombre) return '';
  return recollee;
}

/** Saisie qui désigne une pièce précise (référence, code boîte, code défaut). */
function rechercheParReference(searchQuery) {
  const q = String(searchQuery || '').trim();
  if (!q) return false;
  if (referenceRecollee(q)) return true;
  if (/\s/.test(q) || q.length < 4 || q.length > 20) return false;
  if (!/^[A-Za-z0-9./-]+$/.test(q)) return false;
  return (/[A-Za-z]/.test(q) && /\d/.test(q)) || /\d{3,}/.test(q);
}

/**
 * Dernière chance pour une référence qu'Atlas n'a pas reconnue.
 *
 * Analytics du 22/11/2026 : « 0am325025d », « oam325065 », « 33107602984 »
 * sortaient « aucun résultat » alors que la pièce est au catalogue. Atlas
 * découpe « 0AM 325 025 D » en morceaux et ne le rapproche jamais de
 * « 0am325025d » collé ; il ne sait pas non plus que le client tape la
 * lettre O à la place du zéro.
 *
 * Ici, une simple regex MongoDB (`motifReference`) qui ignore espaces,
 * tirets et points et accepte O pour 0 en tête. Elle ne tourne que si :
 *   — la saisie ressemble à une référence (`rechercheParReference`) ;
 *   — Atlas n'a RIEN trouvé (cas rare, la voie normale reste Atlas).
 * Champs courts seulement (REF_CHAMPS, sans `description`) : l'autocomplétion
 * appelle cette fonction à chaque frappe, un balayage des descriptions
 * (~80 Mo) y serait ruineux. Une référence absente de ces champs doit donc
 * être ajoutée dans « références compatibles » de la fiche.
 * Une erreur ou un délai dépassé ne casse rien : on garde le « 0 résultat ».
 */
async function passeReferenceTolerante(q, construire, lire) {
  if (!rechercheParReference(q)) return null;
  const recollee = String(q).split(/[^\p{L}\p{N}]+/u).filter(Boolean).join('');
  const motif = motifReference(recollee, { chiffresSeuls: true });
  if (!motif) return null;
  const rx = { $regex: motif, $options: 'i' };
  const etape = { $match: { $or: REF_CHAMPS.map((champ) => ({ [champ]: rx })) } };
  try {
    const r = lire(await Product.aggregate(construire(etape)).option({ maxTimeMS: ATLAS_TIMEOUT_MS }));
    return r.totalCount > 0 ? r : null;
  } catch (err) {
    console.warn('[search] passe « référence tolérante » ignorée :', err && err.message);
    return null;
  }
}

async function searchProductsViaAtlas({ baseFilter, searchQuery, sort, page, perPage }) {
  const q = String(searchQuery || '').trim();
  if (!q) return null;
  /* Disjoncteur ouvert → on ne tente même pas : c'est tout l'intérêt. */
  if (!atlasSearchActif()) return null;

  const searchStage = {
    $search: {
      index: ATLAS_SEARCH_INDEX,
      compound: {
        should: [
          { text: { query: q, path: 'name', score: { boost: { value: 10 } }, fuzzy: { maxEdits: 1, prefixLength: 1 } } },
          { autocomplete: { query: q, path: 'name', score: { boost: { value: 6 } } } },
          /* `compatibleReferences` / `searchSynonyms` : sans eux, une pièce dont
             la référence cherchée ne figure que dans ses références compatibles
             restait introuvable. Un chemin absent de l'index Atlas ne fait rien
             — il ne casse pas la requête — donc si ces champs n'y sont pas
             encore mappés, c'est le repli qui les couvre. */
          { text: { query: q, path: ['sku', 'engineCode', 'reference', 'oemRef', 'compatibleReferences', 'searchSynonyms'], score: { boost: { value: 9 } } } },
          { text: { query: q, path: ['brand', 'category', 'compatibility.make', 'compatibility.model', 'compatibility.engine'], score: { boost: { value: 4 } }, fuzzy: { maxEdits: 1 } } },
          { text: { query: q, path: 'description', score: { boost: { value: 1 } }, fuzzy: { maxEdits: 1 } } },
        ],
        minimumShouldMatch: 1,
      },
    },
  };

  const construire = (etape) => {
    const pipeline = [etape];
    if (baseFilter && Object.keys(baseFilter).length) pipeline.push({ $match: baseFilter });

    // Tri explicite (prix / nouveauté) ; sinon on garde l'ordre de pertinence Atlas.
    if (sort === 'price_asc') pipeline.push({ $sort: { priceCents: 1 } });
    else if (sort === 'price_desc') pipeline.push({ $sort: { priceCents: -1 } });
    else if (sort === 'newest') pipeline.push({ $sort: { createdAt: -1 } });

    pipeline.push({
      $facet: {
        results: [{ $skip: Math.max(0, (page - 1) * perPage) }, { $limit: perPage }],
        total: [{ $count: 'n' }],
      },
    });
    return pipeline;
  };
  const lire = (out) => {
    const facet = (out && out[0]) || {};
    return {
      products: Array.isArray(facet.results) ? facet.results : [],
      totalCount: (facet.total && facet.total[0] && facet.total[0].n) || 0,
    };
  };

  /* Passe « référence » : seulement les fiches qui portent la suite exacte
     (« 0AM 325 025 ») ou la référence recollée (« ATC450 », « 02E927770AJ »).
     Si elle trouve quelque chose, c'est la réponse ; sinon, recherche large
     habituelle. Une erreur ici n'est PAS comptée comme une panne Atlas (pas
     de disjoncteur) : on retombe simplement sur la recherche d'avant. */
  const recollee = referenceRecollee(q);
  if (recollee) {
    const etapeReference = {
      $search: {
        index: ATLAS_SEARCH_INDEX,
        compound: {
          should: [
            { phrase: { query: q, path: REF_CHAMPS } },
            { text: { query: recollee, path: REF_CHAMPS } },
          ],
          minimumShouldMatch: 1,
        },
      },
    };
    try {
      const strict = lire(await Product.aggregate(construire(etapeReference)).option({ maxTimeMS: ATLAS_TIMEOUT_MS }));
      if (strict.totalCount > 0) {
        signalerSuccesAtlas();
        return strict;
      }
    } catch (err) {
      console.warn('[search] passe « référence » ignorée :', err && err.message);
    }
  }

  const pipeline = construire(searchStage);

  try {
    /* `maxTimeMS` : sans lui, une requête qui n'obtient pas `mongot` attend
       vingt secondes en retenant une connexion du pool. */
    const out = await Product.aggregate(pipeline).option({ maxTimeMS: ATLAS_TIMEOUT_MS });
    const { products, totalCount } = lire(out);
    signalerSuccesAtlas();
    if (totalCount === 0) {
      const tolerant = await passeReferenceTolerante(q, construire, lire);
      if (tolerant) return tolerant;
    }
    return { products, totalCount };
  } catch (err) {
    console.warn('[search] Atlas Search indisponible, repli moteur JS :', err && err.message);
    signalerEchecAtlas();
    return null;
  }
}

/* États produits pour le filtre catalogue : chaque clé mappe vers une regex
 * sur le champ texte libre badges.condition. Permet de filtrer
 * occasion / reconditionné / neuf sans normaliser la donnée existante. */
const CONDITION_FILTERS = [
  /* `label` est une CLÉ de traduction, pas un texte : ces trois pastilles
     s'affichaient en français au-dessus d'un catalogue allemand. */
  { key: 'occasion', label: 'filters.conditionUsed', rx: /occasion|used|utilis/i },
  { key: 'reconditionne', label: 'filters.conditionRecond', rx: /recondition|refurb|[ée]change\s*standard/i },
  { key: 'neuf', label: 'filters.conditionNew', rx: /\bneuf\b|\bneuve\b|\bnew\b/i },
];
function parseConditionParam(raw) {
  const valid = new Set(CONDITION_FILTERS.map((c) => c.key));
  const list = Array.isArray(raw) ? raw : (typeof raw === 'string' ? raw.split(',') : []);
  const out = [];
  for (const v of list) {
    const k = String(v || '').trim().toLowerCase();
    if (valid.has(k) && !out.includes(k)) out.push(k);
  }
  return out;
}

async function prepareProductListingData(req, options = {}) {
  const { escapeRegex, toNumberOrNull, normalizeProduct } = getProductHelpers();
  const dbConnected = mongoose.connection.readyState === 1;

  // 1) Parsing des query params
  const searchQuery = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  let selectedVehicleMake = typeof req.query.vehicleMake === 'string' ? req.query.vehicleMake.trim() : '';
  let selectedVehicleModel = typeof req.query.vehicleModel === 'string' ? req.query.vehicleModel.trim() : '';
  let selectedVehicleEngine = typeof req.query.vehicleEngine === 'string' ? req.query.vehicleEngine.trim() : '';
  const legacySelectedCategory = typeof req.query.category === 'string' ? req.query.category.trim() : '';
  let selectedMainCategory = typeof req.query.mainCategory === 'string' ? req.query.mainCategory.trim() : '';
  let selectedSubCategory = typeof req.query.subCategory === 'string' ? req.query.subCategory.trim() : '';

  // Preset depuis la page catégorie : si on est sur /categorie/X et qu'aucun
  // mainCategory n'est dans la query, on force le preset. L'utilisateur peut
  // toujours switcher via le filtre (qui mettra ?mainCategory=Y dans l'URL).
  if (!selectedMainCategory && options.presetCategoryName) {
    selectedMainCategory = String(options.presetCategoryName).trim();
  }

  /* Preset depuis les pages /pieces-auto/:make et /pieces-auto/:make/:model :
   * si une marque (et éventuellement un modèle) est encodée dans le path, on
   * force le filtre. L'utilisateur peut switcher via le filtre vehicleMake. */
  if (!selectedVehicleMake && options.presetVehicleMake) {
    selectedVehicleMake = String(options.presetVehicleMake).trim();
  }
  if (!selectedVehicleModel && options.presetVehicleModel) {
    selectedVehicleModel = String(options.presetVehicleModel).trim();
  }
  if (!selectedVehicleEngine && options.presetVehicleEngine) {
    selectedVehicleEngine = String(options.presetVehicleEngine).trim();
  }
  // Véhicule mémorisé en session (sélecteur persistant) : s'applique en dernier
  // recours, quand rien n'est fourni par l'URL ni par un preset de page.
  const _sessionVehicle = (req.session && req.session.vehicle && typeof req.session.vehicle === 'object') ? req.session.vehicle : null;
  /* Recherche d'une RÉFÉRENCE (0AM325025, « atc 450 », 722.9, P17BF) : le véhicule
     mémorisé ne s'applique pas. Un client qui a choisi une Clio puis tape une
     référence de mécatronique VW obtenait « introuvable » (relecture ChatGPT du
     16/11/2026). Une recherche par mots (« plaquettes ») reste filtrée. */
  if (!selectedVehicleMake && _sessionVehicle && _sessionVehicle.make && !rechercheParReference(searchQuery)) {
    selectedVehicleMake = String(_sessionVehicle.make).trim();
    if (!selectedVehicleModel && _sessionVehicle.model) selectedVehicleModel = String(_sessionVehicle.model).trim();
    if (!selectedVehicleEngine && _sessionVehicle.engine) selectedVehicleEngine = String(_sessionVehicle.engine).trim();
  }
  // La motorisation seule n'a pas de sens sans modèle/marque.
  if (selectedVehicleEngine && !selectedVehicleModel) selectedVehicleEngine = '';

  if (!selectedMainCategory && legacySelectedCategory) {
    const parts = legacySelectedCategory
      .split('>')
      .map((p) => String(p || '').trim())
      .filter(Boolean);

    if (parts.length >= 1) {
      selectedMainCategory = parts[0];
      selectedSubCategory = parts.slice(1).join(' > ').trim();
    }
  }

  if (!selectedMainCategory) {
    selectedSubCategory = '';
  }

  let selectedCategoryLabel = selectedSubCategory
    ? `${selectedMainCategory} > ${selectedSubCategory}`
    : selectedMainCategory;
  const selectedStock = typeof req.query.stock === 'string' ? req.query.stock.trim() : '';
  const selectedConditions = parseConditionParam(req.query.condition);
  const sort = typeof req.query.sort === 'string' ? req.query.sort.trim() : '';

  let page = 1;
  if (typeof req.query.page === 'string') {
    const parsedPage = Number(req.query.page);
    if (Number.isFinite(parsedPage) && parsedPage >= 1) {
      page = Math.floor(parsedPage);
    }
  }

  const perPage = PER_PAGE;
  const minPriceEuros = toNumberOrNull(req.query.minPrice);
  const maxPriceEuros = toNumberOrNull(req.query.maxPrice);

  // 2) Catégories disponibles (pour les filtres)
  let categories = [
    'Moteur',
    'Transmission',
    'Carrosserie / Éclairage',
    'Électricité / Électronique',
    'Freinage',
    'Suspension / Direction',
    'Habitacle',
    'Entretien',
    'Autre',
  ];

  let mainCategories = categories.slice();
  let subCategoriesByMain = {};
  const categoryLabels = {};

  if (dbConnected) {
    const dbCategories = await Category.find({ isActive: true })
      .sort({ sortOrder: 1, name: 1 })
      .select('_id name sortOrder ' + langues.CALQUES.map((l) => `localizations.${l}.name`).join(' '))
      .lean();

    /* Les noms de catégorie servent DEUX rôles : valeur de filtre (elle doit
       rester le nom français stocké sur les produits) et libellé affiché. On
       ne traduit donc pas la valeur — on fournit à la vue une table
       « nom FR → libellé DE », qu'elle applique au seul affichage. */
    if (langues.estCalque(req.lang)) {
      for (const c of dbCategories) {
        const frName = typeof c.name === 'string' ? c.name.trim() : '';
        const deName = c.localizations && c.localizations[req.lang] && c.localizations[req.lang].name
          ? String(c.localizations[req.lang].name).trim() : '';
        if (!frName || !deName) continue;
        categoryLabels[frName] = deName;
        /* Aussi segment par segment : le filtre est aplati en « parent » et
           « enfant », jamais en nom complet. */
        const fr = frName.split('>').map((x) => x.trim()).filter(Boolean);
        const de = deName.split('>').map((x) => x.trim()).filter(Boolean);
        if (fr.length === de.length) {
          fr.forEach((seg, i) => { if (seg && de[i] && !categoryLabels[seg]) categoryLabels[seg] = de[i]; });
        }
      }
    }

    const productCategoryCounts = await memoriser(cleMemo('categories', {}), () => Product.aggregate([
      { $match: { category: { $type: 'string', $ne: '' } } },
      { $group: { _id: '$category', count: { $sum: 1 } } },
    ]));

    const usedCountByCategory = new Map();
    const usedMainSet = new Set();
    for (const row of productCategoryCounts) {
      const key = typeof row._id === 'string' ? row._id.trim() : '';
      const count = Number.isFinite(row.count) ? row.count : 0;
      if (!key || count <= 0) continue;

      usedCountByCategory.set(key, count);

      const parts = key
        .split('>')
        .map((p) => String(p || '').trim())
        .filter(Boolean);
      const main = parts[0] || '';
      if (main) usedMainSet.add(main);
    }

    if (dbCategories.length > 0) {
      categories = dbCategories
        .map((c) => (typeof c.name === 'string' ? c.name.trim() : ''))
        .filter(Boolean);

      const mains = [];
      const mainSet = new Set();
      const subsMap = {};

      for (const c of dbCategories) {
        const name = typeof c.name === 'string' ? c.name.trim() : '';
        if (!name) continue;

        const parts = name
          .split('>')
          .map((p) => p.trim())
          .filter(Boolean);
        const main = parts[0] || '';
        const sub = parts.length > 1 ? parts.slice(1).join(' > ').trim() : '';
        if (!main) continue;

        const isUsedMain = usedMainSet.size ? usedMainSet.has(main) : true;
        if (!isUsedMain) continue;

        if (!mainSet.has(main)) {
          mainSet.add(main);
          mains.push(main);
        }

        if (sub) {
          const fullName = `${main} > ${sub}`;
          const isUsedSub = usedCountByCategory.size ? (usedCountByCategory.get(fullName) || 0) > 0 : true;
          if (!isUsedSub) continue;

          if (!subsMap[main]) subsMap[main] = [];
          if (!subsMap[main].includes(sub)) subsMap[main].push(sub);
        }
      }

      if (mains.length > 0) {
        mainCategories = mains;
      }
      subCategoriesByMain = subsMap;
    }
  }

  // 3) Validation : si la catégorie sélectionnée n'existe pas dans le set,
  //    on la wipe (sauf si c'est un preset venant de la page /categorie/:slug,
  //    car dans ce cas la catégorie existe forcément en DB)
  if (selectedMainCategory && Array.isArray(mainCategories) && !mainCategories.includes(selectedMainCategory)) {
    if (!options.presetCategoryName) {
      selectedMainCategory = '';
      selectedSubCategory = '';
    }
  }

  if (selectedMainCategory) {
    const subOptions = selectedMainCategory && subCategoriesByMain
      ? (subCategoriesByMain[selectedMainCategory] || [])
      : [];

    if (selectedSubCategory && Array.isArray(subOptions) && !subOptions.includes(selectedSubCategory)) {
      selectedSubCategory = '';
    }
  }

  selectedCategoryLabel = selectedSubCategory
    ? `${selectedMainCategory} > ${selectedSubCategory}`
    : selectedMainCategory;

  const minPriceCents = minPriceEuros !== null ? Math.round(minPriceEuros * 100) : null;
  const maxPriceCents = maxPriceEuros !== null ? Math.round(maxPriceEuros * 100) : null;

  // 4) Construction du filtre Mongo
  let products = [];
  let totalCount = 0;

  const filter = {};

  // Exclut les brouillons (isPublished === false), ex. produits importés non
  // encore publiés, du listing public. Les produits existants ont isPublished
  // à true par défaut → aucun impact sur le catalogue actuel.
  /* `$in` plutôt que `$ne: false` : même sens (publié, ou champ absent sur
     une vieille fiche), mais deux valeurs ponctuelles que l'index
     {isPublished, createdAt} sait parcourir déjà triées — fini le tri en
     mémoire de 14 000 fiches à chaque page. */
  filter.isPublished = { $in: [true, null] };

  if (selectedVehicleMake || selectedVehicleModel || selectedVehicleEngine) {
    const elem = {};
    if (selectedVehicleMake) {
      elem.make = { $regex: escapeRegex(selectedVehicleMake), $options: 'i' };
    }
    if (selectedVehicleModel) {
      elem.model = { $regex: escapeRegex(selectedVehicleModel), $options: 'i' };
    }
    if (selectedVehicleEngine) {
      elem.engine = { $regex: escapeRegex(selectedVehicleEngine), $options: 'i' };
    }
    filter.compatibility = { $elemMatch: elem };
  }

  if (selectedMainCategory) {
    if (selectedSubCategory) {
      // Sous-catégorie exacte, insensible à la casse (cohérent avec le comptage du menu).
      filter.category = { $regex: new RegExp(`^${escapeRegex(selectedMainCategory)}\\s*>\\s*${escapeRegex(selectedSubCategory)}$`, 'i') };
    } else {
      // Nom exact OU « Nom > … », insensible à la casse (imports = casse variable).
      const rx = `^${escapeRegex(selectedMainCategory)}(\\s*>|$)`;
      filter.category = { $regex: new RegExp(rx, 'i') };
    }
  }

  if (selectedStock === 'in') {
    filter.$or = [{ stockQty: { $gt: 0 } }, { stockQty: null, inStock: true }];
  }

  const priceFilter = {};
  if (minPriceEuros !== null) {
    priceFilter.$gte = Math.round(minPriceEuros * 100);
  }
  if (maxPriceEuros !== null) {
    priceFilter.$lte = Math.round(maxPriceEuros * 100);
  }
  if (Object.keys(priceFilter).length > 0) {
    filter.priceCents = priceFilter;
  }

  if (selectedConditions.length) {
    const rxs = CONDITION_FILTERS.filter((c) => selectedConditions.includes(c.key)).map((c) => c.rx);
    if (rxs.length) filter['badges.condition'] = { $in: rxs };
  }

  // 5) Facettes : marques + modèles véhicules disponibles
  let vehicleMakes = [];
  let vehicleModelsByMake = {};
  // Motorisations par "marque|||modèle" pour le 3e niveau du sélecteur.
  let vehicleEnginesByMakeModel = {};
  if (dbConnected) {
    const rows = await memoriser(cleMemo('vehicules', {}), () => Product.aggregate([
      { $unwind: '$compatibility' },
      {
        $match: {
          'compatibility.make': { $type: 'string', $ne: '' },
        },
      },
      {
        $project: {
          make: { $trim: { input: '$compatibility.make' } },
          model: { $trim: { input: '$compatibility.model' } },
          engine: { $trim: { input: { $ifNull: ['$compatibility.engine', ''] } } },
        },
      },
      {
        $group: {
          _id: {
            make: '$make',
            model: '$model',
            engine: '$engine',
          },
        },
      },
    ]));

    const map = new Map();
    const engMap = new Map();
    for (const r of rows) {
      const make = r && r._id && typeof r._id.make === 'string' ? r._id.make.trim() : '';
      const model = r && r._id && typeof r._id.model === 'string' ? r._id.model.trim() : '';
      const engine = r && r._id && typeof r._id.engine === 'string' ? r._id.engine.trim() : '';
      if (!make) continue;
      if (!map.has(make)) map.set(make, new Set());
      if (model) map.get(make).add(model);
      if (model && engine) {
        const k = make + '|||' + model;
        if (!engMap.has(k)) engMap.set(k, new Set());
        engMap.get(k).add(engine);
      }
    }

    const fusion = fusionnerMarques(map, engMap);
    vehicleMakes = fusion.makes;
    vehicleModelsByMake = fusion.modelsByMake;
    vehicleEnginesByMakeModel = fusion.enginesByMakeModel;
  } else {
    const map = new Map();
    for (const p of Array.isArray(demoProducts) ? demoProducts : []) {
      const compat = Array.isArray(p.compatibility) ? p.compatibility : [];
      for (const c of compat) {
        const make = c && typeof c.make === 'string' ? c.make.trim() : '';
        const model = c && typeof c.model === 'string' ? c.model.trim() : '';
        if (!make) continue;
        if (!map.has(make)) map.set(make, new Set());
        if (model) map.get(make).add(model);
      }
    }

    vehicleMakes = Array.from(map.keys()).sort((a, b) => a.localeCompare(b, 'fr', { sensitivity: 'base' }));
    vehicleModelsByMake = {};
    for (const mk of vehicleMakes) {
      const set = map.get(mk);
      vehicleModelsByMake[mk] = set ? Array.from(set).sort((a, b) => a.localeCompare(b, 'fr', { sensitivity: 'base' })) : [];
    }
  }

  if (selectedVehicleMake && vehicleMakes.length) {
    const needle = selectedVehicleMake.toLowerCase();
    const match = vehicleMakes.find((mk) => String(mk).toLowerCase() === needle);
    if (match) selectedVehicleMake = match;
  }
  if (selectedVehicleModel && selectedVehicleMake && vehicleModelsByMake[selectedVehicleMake]) {
    const models = Array.isArray(vehicleModelsByMake[selectedVehicleMake]) ? vehicleModelsByMake[selectedVehicleMake] : [];
    const needle = selectedVehicleModel.toLowerCase();
    const match = models.find((md) => String(md).toLowerCase() === needle);
    if (match) selectedVehicleModel = match;
  }

  // 6) Tri
  let sortSpec = { createdAt: -1 };
  if (sort === 'price_asc') sortSpec = { priceCents: 1 };
  if (sort === 'price_desc') sortSpec = { priceCents: -1 };
  if (sort === 'newest') sortSpec = { createdAt: -1 };

  /* Plaque d'immatriculation française (« AB-123-CD ») : le catalogue ne se
     filtre pas par plaque. La recherche texte sortait 11 221 fiches, des
     turbos Fiat « Ab » en tête (audit du 16/11/2026). On ne cherche pas : la
     page propose de faire identifier la pièce à partir de la plaque. */
  const requetePlaque = !langues.estCalque(req.lang) && PLAQUE_FR.test(String(searchQuery || '').trim());

  // 7) Récupération produits + pagination
  if (requetePlaque) {
    products = [];
    totalCount = 0;
  } else if (dbConnected) {
    if (searchQuery) {
      // 1) Atlas Search : page classée par pertinence, en ~dizaines de ms,
      //    quel que soit le volume du catalogue (voie normale).
      /* L'index Atlas ne cartographie que les champs français : lui poser une
         question allemande revient à chercher dans un dictionnaire qui ne
         contient pas la langue. Sous /de on prend donc directement le repli,
         qui, lui, sait lire `localizations.de`. À reconsidérer le jour où les
         champs allemands seront ajoutés à l'index côté Atlas. */
      const atlas = langues.estCalque(req.lang)
        ? null
        : await searchProductsViaAtlas({ baseFilter: filter, searchQuery, sort, page, perPage });
      if (atlas) {
        totalCount = atlas.totalCount;
        const totalPagesRaw = Math.max(1, Math.ceil(totalCount / perPage));
        if (totalCount > 0 && page > totalPagesRaw) {
          // Page hors limite → on relit la dernière page valide.
          page = totalPagesRaw;
          const reread = await searchProductsViaAtlas({ baseFilter: filter, searchQuery, sort, page, perPage });
          products = ((reread && reread.products) || []).map(normalizeProduct);
        } else {
          products = atlas.products.map(normalizeProduct);
        }
      } else {
        /* 2) Repli (Atlas indisponible) : classement JS.
         *
         * Ce chemin chargeait `Product.find(filter)` en ENTIER — 14 464 fiches
         * à ~5,5 Ko, soit ~80 Mo transférés et gardés en mémoire À CHAQUE
         * RECHERCHE, puisque le texte cherché n'est pas dans `filter` (il ne
         * sert qu'au classement). C'est ce qui a mis le site à terre le
         * 21/08/2026, pas la panne d'Atlas elle-même.
         *
         * Deux garde-fous :
         *   — un préfiltre regex côté MongoDB : le tri se fait toujours en JS,
         *     mais on ne rapatrie que les fiches qui contiennent au moins un
         *     des mots cherchés. Le filtrage coûte un balayage côté serveur
         *     (bon marché) au lieu d'un transfert de 80 Mo (ruineux) ;
         *   — un plafond dur, pour qu'une requête d'un seul caractère ne
         *     puisse pas contourner le préfiltre.
         */
        const filtreRepli = filtreTexteRepli(filter, searchQuery, req.lang);
        const matchedProductsBruts = await Product.find(filtreRepli)
          .limit(REPLI_MAX_PRODUITS)
          .lean();
        /* Le classement travaille sur `name`, `description`, `keyPoints`… : en
           allemand il faut lui donner la fiche traduite, sinon il rejette une
           fiche que le préfiltre venait de retenir sur son titre allemand. */
        const matchedProducts = langues.estCalque(req.lang)
          ? matchedProductsBruts.map((p) => productI18n.localizeProduct(p, req.lang))
          : matchedProductsBruts;
        if (matchedProductsBruts.length >= REPLI_MAX_PRODUITS) {
          /* Jamais silencieux : au plafond, le classement ne voit qu'une
             partie du catalogue et les résultats sont incomplets. */
          console.warn('[search] repli plafonné à ' + REPLI_MAX_PRODUITS
            + ' fiches pour « ' + searchQuery + ' » — résultats potentiellement incomplets.');
        }
        const rankedProducts = sortRankedProducts(rankProducts(matchedProducts, searchQuery), sort);
        totalCount = rankedProducts.length;
        const totalPagesRaw = Math.max(1, Math.ceil(totalCount / perPage));
        if (page > totalPagesRaw) page = totalPagesRaw;
        products = rankedProducts
          .slice((page - 1) * perPage, page * perPage)
          .map((entry) => entry.product)
          .map(normalizeProduct);
      }
    } else {
      totalCount = await Product.countDocuments(filter);
      const totalPagesRaw = Math.max(1, Math.ceil(totalCount / perPage));
      if (page > totalPagesRaw) page = totalPagesRaw;

      products = await Product.find(filter)
        .sort(sortSpec)
        .skip((page - 1) * perPage)
        .limit(perPage)
        .lean();

      products = products.map(normalizeProduct);
    }

    const noFilters =
      !searchQuery &&
      !selectedMainCategory &&
      !selectedSubCategory &&
      !selectedStock &&
      selectedConditions.length === 0 &&
      minPriceEuros === null &&
      maxPriceEuros === null;

    if (totalCount === 0 && noFilters) {
      totalCount = demoProducts.length;
      const totalPagesRaw = Math.max(1, Math.ceil(totalCount / perPage));
      if (page > totalPagesRaw) page = totalPagesRaw;
      products = demoProducts
        .slice((page - 1) * perPage, page * perPage)
        .map(normalizeProduct);
    }
  } else {
    const filteredProducts = demoProducts
      .filter((p) => {
        if (selectedVehicleMake || selectedVehicleModel) {
          const compat = Array.isArray(p.compatibility) ? p.compatibility : [];
          const mk = String(selectedVehicleMake || '').toLowerCase();
          const md = String(selectedVehicleModel || '').toLowerCase();
          const ok = compat.some((c) => {
            if (!c) return false;
            const cMake = String(c.make || '').toLowerCase();
            const cModel = String(c.model || '').toLowerCase();
            if (mk && !cMake.includes(mk)) return false;
            if (md && !cModel.includes(md)) return false;
            return true;
          });
          if (!ok) return false;
        }

        if (selectedMainCategory) {
          if (selectedSubCategory) {
            const full = `${selectedMainCategory} > ${selectedSubCategory}`;
            if (p.category !== full) return false;
          } else {
            if (p.category !== selectedMainCategory && !String(p.category || '').startsWith(`${selectedMainCategory} >`)) {
              return false;
            }
          }
        }
        if (selectedStock === 'in' && !p.inStock) return false;

        if (selectedConditions.length) {
          const cond = String((p.badges && p.badges.condition) || '');
          const rxs = CONDITION_FILTERS.filter((c) => selectedConditions.includes(c.key)).map((c) => c.rx);
          if (!rxs.some((rx) => rx.test(cond))) return false;
        }

        if (minPriceCents !== null && p.priceCents < minPriceCents) return false;
        if (maxPriceCents !== null && p.priceCents > maxPriceCents) return false;

        return true;
      })
      .slice();

    if (searchQuery) {
      const rankedProducts = sortRankedProducts(rankProducts(filteredProducts, searchQuery), sort);
      totalCount = rankedProducts.length;

      const totalPagesRaw = Math.max(1, Math.ceil(totalCount / perPage));
      if (page > totalPagesRaw) page = totalPagesRaw;

      products = rankedProducts
        .slice((page - 1) * perPage, page * perPage)
        .map((entry) => normalizeProduct(entry.product));
    } else {
      products = filteredProducts.map(normalizeProduct);
      totalCount = products.length;

      const totalPagesRaw = Math.max(1, Math.ceil(totalCount / perPage));
      if (page > totalPagesRaw) page = totalPagesRaw;

      if (sort === 'price_asc') {
        products.sort((a, b) => a.priceCents - b.priceCents);
      }
      if (sort === 'price_desc') {
        products.sort((a, b) => b.priceCents - a.priceCents);
      }

      products = products.slice((page - 1) * perPage, page * perPage);
    }
  }

  const totalPages = Math.max(1, Math.ceil(totalCount / perPage));

  // 8) Enrichissement (URLs publiques + image SEO)
  const productsWithPublicPath = (products || []).map((p) => {
    const rawImage = p.imageUrl
      || (Array.isArray(p.galleryUrls) && p.galleryUrls.find((u) => typeof u === 'string' && u.trim()))
      || '';
    return {
      ...p,
      publicPath: buildProductPublicPath(p),
      imageUrl: buildSeoMediaUrl(rawImage, p.name),
    };
  });

  // 9) SEO meta (canonical, hreflang, robots, title, description)
  const baseUrl = getPublicBaseUrlFromReq(req);
  /* `de` manquait ici : le catalogue allemand se déclarait canonique vers la
     version FRANÇAISE, donc /de/produits ne pouvait pas être indexé. */
  const langPrefix = langues.prefixe(req.lang);
  const pathWithoutLang = (req.res && req.res.locals && req.res.locals.currentPathWithoutLang) || req.path;
  const hreflang = buildHreflangSet(baseUrl, pathWithoutLang, {
    deHref: baseUrl ? `${baseUrl}/de/produits` : '/de/produits',
    /* Page de listing, sans texte traduit propre : déclarée dès l'ouverture. */
    enHref: { href: baseUrl ? `${baseUrl}/en/produits` : '/en/produits', relu: true },
  });
  // Note: le canonical par défaut pointe vers /produits. Les controllers
  // peuvent l'override (la page catégorie veut son propre canonical).
  const canonicalUrl = baseUrl ? `${baseUrl}${langPrefix}/produits` : `${langPrefix}/produits`;

  const hasAnyFilter =
    !!searchQuery ||
    !!selectedVehicleMake ||
    !!selectedVehicleModel ||
    !!selectedMainCategory ||
    !!selectedSubCategory ||
    !!selectedStock ||
    selectedConditions.length > 0 ||
    minPriceEuros !== null ||
    maxPriceEuros !== null ||
    (!!sort && sort !== 'newest') ||
    (Number(page) || 1) > 1;

  const defaultMetaRobots = (req.res && req.res.locals && req.res.locals.metaRobots) || undefined;
  const metaRobots = hasAnyFilter ? 'noindex, follow' : defaultMetaRobots;

  const titleParts = [];
  /* Le titre porte le libellé AFFICHÉ, pas la valeur de filtre : l'onglet du
     catalogue allemand annonçait « Autoteile-Katalog (Mécatroniques &
     calculateurs) » sous un H1 et une facette en allemand. */
  if (selectedCategoryLabel) titleParts.push(String(categoryLabels[String(selectedCategoryLabel).trim()] || selectedCategoryLabel));
  if (searchQuery) titleParts.push(`${t(req.lang, 'catalog.searchPrefix')}: ${searchQuery}`);
  const titleSuffix = titleParts.length ? ` (${titleParts.join(' • ')})` : '';
  const title = t(req.lang, 'catalog.metaTitle', { suffix: titleSuffix });

  const metaDescription = t(req.lang, 'catalog.metaDescription');

  // Compteurs de facettes CROISÉS : chaque facette est comptée en appliquant
  // tous les AUTRES filtres actifs (on clone `filter` en retirant la clé de la
  // facette concernée). Best-effort : si une agrégation échoue, le listing
  // reste fonctionnel (compteurs vides).
  const mainCategoryCounts = {};
  const categoryCounts = {};
  const conditionCounts = {};
  const makeCounts = {};
  if (dbConnected) {
    try {
      const catScope = { ...filter }; delete catScope.category;
      const makeScope = { ...filter }; delete makeScope.compatibility;
      const condScope = { ...filter }; delete condScope['badges.condition'];
      const [catRows, makeRows, condRows] = await memoriser(cleMemo('facettes', filter), () => Promise.all([
        Product.aggregate([
          { $match: { ...catScope, category: { $type: 'string', $ne: '' } } },
          { $group: { _id: '$category', n: { $sum: 1 } } },
        ]),
        Product.aggregate([
          { $match: makeScope },
          { $unwind: '$compatibility' },
          { $match: { 'compatibility.make': { $type: 'string', $ne: '' } } },
          { $group: { _id: { p: '$_id', m: { $trim: { input: '$compatibility.make' } } } } },
          { $group: { _id: '$_id.m', n: { $sum: 1 } } },
        ]),
        Promise.all(CONDITION_FILTERS.map(async (c) => ({
          key: c.key,
          n: await Product.countDocuments({ ...condScope, 'badges.condition': { $regex: c.rx } }),
        }))),
      ]));
      for (const r of catRows) {
        const full = String(r._id || '').trim();
        const n = Number(r.n) || 0;
        if (!full) continue;
        categoryCounts[full] = n;
        const main = full.split('>')[0].trim();
        if (main) mainCategoryCounts[main] = (mainCategoryCounts[main] || 0) + n;
      }
      for (const r of makeRows) {
        const k = String(r._id || '').trim();
        if (k) makeCounts[k] = Number(r.n) || 0;
      }
      for (const r of condRows) conditionCounts[r.key] = Number(r.n) || 0;
    } catch (_) { /* compteurs best-effort */ }
  }

  return {
    // SEO
    title,
    metaDescription,
    canonicalUrl,
    ...hreflang,
    ogTitle: title,
    ogDescription: metaDescription,
    ogUrl: canonicalUrl,
    metaRobots,
    // Layout / data
    dbConnected,
    searchQuery,
    requetePlaque,
    rechercheReference: rechercheParReference(searchQuery),
    selectedVehicleMake,
    selectedVehicleModel,
    selectedVehicleEngine,
    vehicleMakes,
    vehicleModelsByMake,
    vehicleEnginesByMakeModel,
    selectedMainCategory,
    selectedSubCategory,
    selectedCategoryLabel,
    selectedStock,
    selectedConditions,
    conditionOptions: CONDITION_FILTERS.map((c) => ({ key: c.key, label: t(req.lang, c.label) })),
    mainCategoryCounts,
    categoryCounts,
    conditionCounts,
    makeCounts,
    minPriceEuros,
    maxPriceEuros,
    sort,
    categories,
    mainCategories,
    subCategoriesByMain,
    categoryLabels,
    returnTo: req.originalUrl,
    products: productsWithPublicPath,
    page,
    perPage,
    totalCount,
    totalPages,
    activeFilterCount: countActiveFilters({
      searchQuery,
      selectedVehicleMake,
      selectedVehicleModel,
      selectedMainCategory,
      selectedSubCategory,
      selectedStock,
      selectedConditions,
      minPriceEuros,
      maxPriceEuros,
    }),
  };
}

function countActiveFilters(s) {
  let count = 0;
  if (s.searchQuery) count++;
  if (s.selectedVehicleMake) count++;
  if (s.selectedVehicleModel) count++;
  if (s.selectedMainCategory) count++;
  if (s.selectedSubCategory) count++;
  if (s.selectedStock) count++;
  if (Array.isArray(s.selectedConditions)) count += s.selectedConditions.length;
  if (s.minPriceEuros !== null && s.minPriceEuros !== undefined) count++;
  if (s.maxPriceEuros !== null && s.maxPriceEuros !== undefined) count++;
  return count;
}

/**
 * Arbre véhicule (marques → modèles → motorisations) calculé depuis la
 * compatibilité des produits. Utilisé par l'endpoint /api/vehicules pour
 * alimenter le sélecteur de véhicule où qu'il soit (home, header, listing).
 */
/* ── Liste des marques du sélecteur véhicule ───────────────────────────────
 * Les marques viennent telles quelles des fiches importées : « SEAT » et
 * « Seat », « MINI » et « Mini » apparaissaient en double, et des valeurs qui
 * ne sont pas des marques (« Distrimotor » — un concurrent —, « Ct »,
 * « Serie ») s'affichaient dans la liste (audit ChatGPT du 16/11/2026).
 *
 * Fusion SANS changer le filtre : la recherche par marque est déjà
 * insensible à la casse (regex « i »), choisir « SEAT » trouve aussi les
 * fiches « Seat ». Idem « Mercedes-Benz » rangée sous « Mercedes ».
 * « VW » / « Volkswagen » ou « Citroen » / « Citroën » ne sont PAS
 * fusionnées : le filtre ne les relierait pas.
 */
const MARQUES_ECARTEES = new Set(['distrimotor', 'ct', 'serie']);

function libelleMarquePrefere(a, b) {
  const note = (m) => (/^[A-Z0-9]{2,4}$/.test(m) ? 3 : (/^[A-ZÀ-Ý][a-zà-ÿ]/.test(m) ? 2 : 1));
  const na = note(a);
  const nb = note(b);
  if (na !== nb) return na > nb ? a : b;
  return a.localeCompare(b, 'fr') <= 0 ? a : b;
}

/**
 * @param {Map<string, Set<string>>} parMarque  marque brute → modèles
 * @param {Map<string, Set<string>>} parMoteur  « marque|||modèle » → motorisations
 */
function fusionnerMarques(parMarque, parMoteur) {
  const cmp = (a, b) => a.localeCompare(b, 'fr', { sensitivity: 'base' });
  const libelles = new Map(); // clé minuscule → libellé retenu
  for (const mk of parMarque.keys()) {
    const cle = mk.toLowerCase();
    if (MARQUES_ECARTEES.has(cle)) continue;
    libelles.set(cle, libelles.has(cle) ? libelleMarquePrefere(libelles.get(cle), mk) : mk);
  }
  /* « Mercedes-Benz » sous « Mercedes », « Alfa Romeo » sous « Alfa » : le filtre
     cherche la marque comme un MORCEAU du texte, donc « Mercedes » trouve déjà
     les fiches « Mercedes-Benz » (l'inverse est faux). On garde la forme courte. */
  const cles = Array.from(libelles.keys()).sort((x, y) => x.length - y.length);
  for (const longue of cles) {
    const courte = cles.find((c) => c.length < longue.length && (longue.startsWith(c + ' ') || longue.startsWith(c + '-')));
    if (courte && libelles.has(courte)) libelles.set(longue, libelles.get(courte));
  }
  const modeles = new Map();
  for (const [mk, set] of parMarque.entries()) {
    const libelle = libelles.get(mk.toLowerCase());
    if (!libelle) continue;
    if (!modeles.has(libelle)) modeles.set(libelle, new Set());
    for (const md of set) modeles.get(libelle).add(md);
  }
  const moteurs = new Map();
  for (const [k, set] of (parMoteur || new Map()).entries()) {
    const [mk, md] = k.split('|||');
    const libelle = libelles.get(String(mk || '').toLowerCase());
    if (!libelle) continue;
    const cle = libelle + '|||' + md;
    if (!moteurs.has(cle)) moteurs.set(cle, new Set());
    for (const en of set) moteurs.get(cle).add(en);
  }
  const makes = Array.from(modeles.keys()).sort(cmp);
  const modelsByMake = {};
  for (const mk of makes) modelsByMake[mk] = Array.from(modeles.get(mk)).sort(cmp);
  const enginesByMakeModel = {};
  for (const [k, set] of moteurs.entries()) enginesByMakeModel[k] = Array.from(set).sort(cmp);
  return { makes, modelsByMake, enginesByMakeModel };
}

async function getVehicleTree(dbConnected) {
  const makesSet = new Map(); // make -> Set(models)
  const engMap = new Map(); // "make|||model" -> Set(engines)

  const ingest = (make, model, engine) => {
    const mk = typeof make === 'string' ? make.trim() : '';
    const md = typeof model === 'string' ? model.trim() : '';
    const en = typeof engine === 'string' ? engine.trim() : '';
    if (!mk) return;
    if (!makesSet.has(mk)) makesSet.set(mk, new Set());
    if (md) makesSet.get(mk).add(md);
    if (md && en) {
      const k = mk + '|||' + md;
      if (!engMap.has(k)) engMap.set(k, new Set());
      engMap.get(k).add(en);
    }
  };

  if (dbConnected) {
    const rows = await Product.aggregate([
      { $unwind: '$compatibility' },
      { $match: { 'compatibility.make': { $type: 'string', $ne: '' }, isPublished: { $ne: false } } },
      {
        $group: {
          _id: {
            make: { $trim: { input: '$compatibility.make' } },
            model: { $trim: { input: { $ifNull: ['$compatibility.model', ''] } } },
            engine: { $trim: { input: { $ifNull: ['$compatibility.engine', ''] } } },
          },
        },
      },
    ]);
    for (const r of rows) {
      const id = r && r._id ? r._id : {};
      ingest(id.make, id.model, id.engine);
    }
  } else {
    for (const p of Array.isArray(demoProducts) ? demoProducts : []) {
      for (const c of (Array.isArray(p.compatibility) ? p.compatibility : [])) {
        ingest(c && c.make, c && c.model, c && c.engine);
      }
    }
  }

  return fusionnerMarques(makesSet, engMap);
}

module.exports = {
  _memo: { cleMemo, memoriser, viderMemo, MEMO_MS, MEMO_MAX },
  prepareProductListingData,
  getVehicleTree,
  fusionnerMarques,
  searchProductsViaAtlas,
  referenceRecollee,
  rechercheParReference,
  filtreTexteRepli,
  motifSansAccent,
  motifReference,
  reinitialiserDisjoncteur,
  REPLI_MAX_PRODUITS,
  PER_PAGE,
};
