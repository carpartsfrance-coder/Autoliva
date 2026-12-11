'use strict';

/**
 * Migration ONE-SHOT : politique de confidentialité Autoliva, mesure
 * d'audience du site (suivi des visiteurs qui l'acceptent dans le bandeau
 * cookies, services/suiviComplet.js, 30/11/2026).
 *
 * Ne fait rien tant que SUIVI_COMPLET n'est pas « accord ». Ajoute un point
 * « 5 bis » juste avant « 6. Vos droits… », en français et dans la version
 * allemande si elle existe. Le texte de la page est du texte brut (les
 * retours à la ligne deviennent des <br/>, services/legalPages.js) : pas de
 * balise ici. Point 6 introuvable : le passage est ajouté à la fin. Non
 * bloquante.
 */

const brand = require('../config/brand');

const MARKER_KEY = 'autoliva-suivi-audience-v1';

function passageFr(jours) {
  return '5 bis. Mesure d’audience du site\n'
    + 'Si vous acceptez « Mesure d’audience » dans le bandeau cookies, le site enregistre aussi votre navigation, pour comprendre comment il est utilisé et l’améliorer : pages vues, clics, défilement, temps passé, étapes du panier et de la commande, type d’appareil, navigateur, taille d’écran, langue, adresse IP, et un enregistrement de l’écran qui permet de revoir la visite. Le texte que vous tapez dans les champs n’est jamais enregistré, ni vos mots de passe et données de paiement ; les pages de votre compte et de la commande sont enregistrées sans leur texte. Si vous passez commande ou vous connectez à votre compte, cette navigation est rattachée à votre commande ou à votre compte.\n'
    + `Deux cookies relient vos pages entre elles : alt_vid (13 mois) et alt_sid (30 minutes). Ces données sont gardées chez notre hébergeur, réservées à notre équipe, jamais vendues ni partagées, et effacées ${jours} jours après votre dernière visite. Base légale : votre consentement, que vous pouvez retirer à tout moment avec le lien « Gérer mes cookies » en bas de page ; l’enregistrement s’arrête alors et ses cookies sont effacés.`;
}

function passageDe(jours) {
  return '5a. Reichweitenmessung der Website\n'
    + 'Wenn Sie im Cookie-Banner „Reichweitenmessung“ akzeptieren, zeichnet die Website auch Ihre Navigation auf, um zu verstehen, wie sie genutzt wird, und sie zu verbessern: aufgerufene Seiten, Klicks, Scrollen, Verweildauer, Schritte im Warenkorb und in der Bestellung, Gerätetyp, Browser, Bildschirmgröße, Sprache, IP-Adresse und eine Bildschirmaufzeichnung, mit der sich der Besuch noch einmal ansehen lässt. Was Sie in Felder eingeben, wird nie aufgezeichnet, ebenso wenig Passwörter und Zahlungsdaten; die Seiten Ihres Kontos und der Bestellung werden ohne ihren Text aufgezeichnet. Wenn Sie bestellen oder sich in Ihr Konto einloggen, wird diese Navigation Ihrer Bestellung oder Ihrem Konto zugeordnet.\n'
    + `Zwei Cookies verbinden Ihre Seitenaufrufe: alt_vid (13 Monate) und alt_sid (30 Minuten). Diese Daten werden bei unserem Hosting-Anbieter gespeichert, sind unserem Team vorbehalten, werden nie verkauft oder weitergegeben und ${jours} Tage nach Ihrem letzten Besuch gelöscht. Rechtsgrundlage: Ihre Einwilligung, die Sie jederzeit über den Link „Cookies verwalten“ unten auf der Seite widerrufen können; die Aufzeichnung endet dann und ihre Cookies werden gelöscht.`;
}

const LANGUES = {
  fr: { ancre: /(\r?\n[ \t]*\r?\n)(6\.\s*Vos droits)/, deja: 'Mesure d’audience du site', passage: passageFr },
  de: { ancre: /(\r?\n[ \t]*\r?\n)(6\.\s*Ihre Rechte)/, deja: 'Reichweitenmessung der Website', passage: passageDe },
};

/** Ajoute le passage avant le point 6 (ou à la fin). Renvoie le texte et s'il a changé. */
function ajouter(contenu, langue = 'fr', jours = 30) {
  const texte = String(contenu || '');
  const L = LANGUES[langue];
  if (!L || !texte.trim() || texte.includes(L.deja)) return { texte, fait: false, ancre: false };
  const m = texte.match(L.ancre);
  if (m) {
    const i = m.index + m[1].length;
    return { texte: texte.slice(0, i) + L.passage(jours) + m[1] + texte.slice(i), fait: true, ancre: true };
  }
  return { texte: `${texte.replace(/\s+$/, '')}\n\n${L.passage(jours)}`, fait: true, ancre: false };
}

async function autolivaSuiviAudience(connection) {
  try {
    if (brand.isCampToit) return; // ALTIVA a sa propre politique (dépôt camptoit)
    if (String(process.env.SUIVI_COMPLET || '').trim().toLowerCase() !== 'accord') return;
    const db = connection && connection.db ? connection.db : null;
    if (!db) return;
    const markers = db.collection('migrationsapplied');
    if (await markers.findOne({ key: MARKER_KEY })) return;

    const jours = Number(process.env.SUIVI_RETENTION_JOURS) || 30;
    const pages = db.collection('legalpages');
    const page = await pages.findOne({ slug: 'confidentialite' }, { projection: { content: 1, localizations: 1 } });
    const faits = [];
    const sansAncre = [];
    if (page) {
      const set = {};
      const fr = ajouter(page.content, 'fr', jours);
      if (fr.fait) { set.content = fr.texte; faits.push('fr'); if (!fr.ancre) sansAncre.push('fr'); }
      const contenuDe = page.localizations && page.localizations.de && page.localizations.de.content;
      const de = ajouter(contenuDe, 'de', jours);
      if (de.fait) { set['localizations.de.content'] = de.texte; faits.push('de'); if (!de.ancre) sansAncre.push('de'); }
      if (faits.length) await pages.updateOne({ _id: page._id }, { $set: { ...set, updatedAt: new Date() } });
    }
    await markers.insertOne({ key: MARKER_KEY, appliedAt: new Date(), faits });
    console.log(`[migration] ${MARKER_KEY} : ${faits.length ? `politique de confidentialité complétée (${faits.join(', ')})` : 'politique inchangée'}.`);
    if (sansAncre.length) console.warn(`[migration] ${MARKER_KEY} : point 6 introuvable (${sansAncre.join(', ')}), passage ajouté à la fin — à vérifier sur /legal/confidentialite.`);
  } catch (err) {
    console.error(`[migration] ${MARKER_KEY} échouée :`, err && err.message ? err.message : err);
  }
}

module.exports = { autolivaSuiviAudience, ajouter, MARKER_KEY };
