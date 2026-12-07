'use strict';

/**
 * Détection des leads de spam déposés par les formulaires publics.
 *
 * ── Le problème observé (09/2026) ───────────────────────────────────────────
 *
 * La page « Leads à relancer » se remplissait de faux contacts : 73 sur 191
 * envois du formulaire de contact, soit 38 % de cette source, avec une
 * accélération nette (15 en août, 57 sur les trois premiers jours de
 * septembre). Le commercial perdait son temps à trier.
 *
 * Le formulaire a pourtant DÉJÀ un champ-piège (`website`, invisible) et un
 * limiteur à 12 envois par IP toutes les 10 minutes. Le robot passait quand
 * même : il ne remplit que les champs qu'il reconnaît (donc pas le piège) et
 * il tourne sur des dizaines d'IP différentes (donc jamais le limiteur).
 *
 * ── Pourquoi un SCORE et pas une règle unique ───────────────────────────────
 *
 * Le signal le plus net était le téléphone : suite de chiffres sans 0 ni +33.
 * Mais l'appliquer seul aurait écarté cinq vrais prospects en cinq mois — un
 * Italien, un Marocain, un Canadien. Autoliva vend en Europe : un numéro
 * étranger n'est pas une preuve.
 *
 * On exige donc DEUX signaux concordants. Vérifié sur les 3 027 leads
 * existants : les 72 du robot en réunissent au moins deux, aucun lead
 * légitime n'en réunit deux.
 *
 * ── Ce qu'on en fait ────────────────────────────────────────────────────────
 *
 * On n'affiche pas d'erreur au visiteur : le formulaire répond comme d'habitude
 * (même traitement que le champ-piège). Un robot à qui l'on dit « rejeté »
 * adapte son gabarit ; un robot qui croit avoir réussi continue à parler dans
 * le vide. Le lead est simplement marqué et rangé, jamais présenté au
 * commercial.
 */

/** Un numéro français commence par 0, ou par +33 / 0033 / 33. */
function telephoneEtranger(brut) {
  const s = String(brut || '').replace(/[\s.\-()]/g, '');
  if (!s) return false;
  if (/^\+/.test(s)) return false;           // format international explicite : le visiteur sait ce qu'il fait
  if (/^0/.test(s)) return false;            // numéro français
  if (/^(33|0033)/.test(s)) return false;    // France sans le +
  return /^[1-9][0-9]{9,14}$/.test(s);       // suite de chiffres nue, longueur d'un numéro
}

/* ── Lien dans le nom (12/2026) ─────────────────────────────────────────────
 *
 * Troisième robot, apparu le 06/12/2026 : 72 faux contacts en 18 heures, un
 * toutes les deux minutes, chacun sur une adresse Gmail différente. Il met sa
 * phrase d'appât DANS le nom, lien compris (« Sofia_plus started a chat:
 * https://share.google/… »), et la recopie en message.
 *
 * Il ne réunissait qu'un signal (« demande creuse ») : son téléphone a l'air
 * français et le formulaire a bien été affiché. Il passait donc le filtre.
 *
 * Ce signal-là suffit SEUL : personne ne s'appelle « https://… ». Vérifié le
 * 07/12/2026 sur les 6 185 leads de la base : 73 noms contiennent un lien,
 * les 73 sont des robots, aucun vrai client. Le lien n'est cherché que dans
 * le nom — un vrai client peut coller le lien d'une annonce dans son message.
 */
const LIEN = /:\/\/|www\.|\b[a-z0-9-]+(\.[a-z0-9-]+)+\/\S/i;

function lienDansLeNom(prenom, nom) {
  return LIEN.test(`${prenom || ''} ${nom || ''}`);
}

/** Signaux qui suffisent seuls à écarter l'envoi. */
const SIGNAUX_DECISIFS = new Set(['lien_dans_le_nom']);

/**
 * Signaux observés. Chacun est insuffisant seul, sauf ceux de
 * SIGNAUX_DECISIFS.
 * @returns {string[]} les noms des signaux déclenchés
 */
function signaux({ firstName, lastName, phone, message, vehicle, plate, ref, hasFormTimestamp } = {}) {
  const trouves = [];
  const prenom = String(firstName || '').trim();
  const nom = String(lastName || '').trim();
  const msg = String(message || '').trim();

  if (telephoneEtranger(phone)) trouves.push('telephone_etranger');

  /* Le robot suffixe ses noms : « Robertdom », « DennisdomGM ». Un patronyme
     réel finissant par « dom » existe, d'où le besoin d'un second signal. */
  if (/dom(gm)?$/i.test(prenom) || /dom(gm)?$/i.test(nom)) trouves.push('nom_suffixe_dom');

  /* Demande creuse : un message court, aucun véhicule, aucune plaque, aucune
     référence. Un vrai client qui écrit décrit toujours sa pièce ou sa voiture.
     (Message vide = formulaire simplifié, ce n'est PAS un signal.) */
  if (msg && msg.length < 80 && !String(vehicle || '').trim()
      && !String(plate || '').trim() && !String(ref || '').trim()) {
    trouves.push('demande_creuse');
  }

  /* Envoi sans avoir affiché le formulaire : le cookie posé au GET est absent.
     Signal fort mais pas décisif seul — un visiteur qui bloque les cookies
     tomberait dessus. */
  if (hasFormTimestamp === false) trouves.push('formulaire_jamais_affiche');

  if (lienDansLeNom(prenom, nom)) trouves.push('lien_dans_le_nom');

  return trouves;
}

/**
 * Verdict à partir des signaux : deux concordants (seuil validé sur les 3 027
 * leads de 09/2026), ou un seul s'il est décisif.
 */
function suffisant(liste) {
  const s = Array.isArray(liste) ? liste : [];
  return s.length >= 2 || s.some((nom) => SIGNAUX_DECISIFS.has(nom));
}

function estSpam(champs) {
  return suffisant(signaux(champs));
}

/* ── Formulaire « Conseil expert » des articles de blog (11/2026) ───────────
 *
 * Deuxième robot, autre gabarit : 209 faux leads en 8 jours sur un seul
 * article (boîte BMW GA6HP26Z), soit 91 % de la source « Article blog ».
 * Prénom seul (« Lacey », « Tina »…), numéro américain au format
 * international (+1…), email japonais ou américain, message en anglais sans
 * rapport (« this product is tasty »), aucun véhicule, aucune plaque, aucun
 * VIN. Le filtre du formulaire de contact ne le voyait pas : son numéro
 * commence par « + », donc n'est pas une « suite de chiffres nue ».
 *
 * Même principe : DEUX signaux concordants. Mesuré le 18/11/2026 sur les 230
 * leads « Article blog » des 90 derniers jours : 209/209 robots écartés, 0
 * des 21 vrais demandeurs touché (tous en 06/07 ou sans téléphone, et 18 sur
 * 21 décrivent leur véhicule).
 */

/** Indicatifs des pays où Autoliva a de vrais clients : toute l'Europe (+3x,
    +4x), la Turquie, le Maghreb et l'outre-mer français. */
const INDICATIFS_DESSERVIS = /^\+(3\d|4\d|90|212|213|216|262|269|508|590|594|596|681|687|689)/;

/** Numéro au format international explicite, hors des pays desservis. */
function telephoneHorsZone(brut) {
  const s = String(brut || '').replace(/[\s.\-()]/g, '');
  if (!/^\+\d{6,}$/.test(s)) return false;
  return !INDICATIFS_DESSERVIS.test(s);
}

function signauxBlog({ phone, vehicle, vin, plate } = {}) {
  const trouves = [];
  if (telephoneHorsZone(phone)) trouves.push('telephone_hors_zone');
  /* Le formulaire demande le véhicule et le VIN : un vrai demandeur en remplit
     presque toujours un. Seul, ce n'est pas une preuve (le formulaire de la
     colonne de droite ne demande que l'email). */
  if (!String(vehicle || '').trim() && !String(vin || '').trim() && !String(plate || '').trim()) {
    trouves.push('aucun_vehicule');
  }
  return trouves;
}

function estSpamBlog(champs) {
  return signauxBlog(champs).length >= 2;
}

module.exports = {
  estSpam, signaux, suffisant, telephoneEtranger, lienDansLeNom,
  estSpamBlog, signauxBlog, telephoneHorsZone,
};
