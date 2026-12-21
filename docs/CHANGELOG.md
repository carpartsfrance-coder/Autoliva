# Changelog

## 2026-11-29 — Page anglaise « DSG7 mechatronic » (test Pays-Bas / Belgique)

Keyword Planner (nov. 2026) : ~410 recherches/mois aux Pays-Bas pour la mécatronique DSG7, surtout en anglais (« dsg7 mechatronic », « dq200 mechatronic »). Killian veut tester ce marché avec une page qui convainc un client étranger.

- **`/en/dsg7-mechatronic`** : page de vente 100 % en anglais, autonome (en-tête et pied de page à elle, aucun menu français). Déclarée dans `app.js` AVANT le 301 de `/en/*`, qui reste en place pour tout le reste.
- **Décisions de Killian** : mécatronique pré-programmée au VIN (« no cloning, no coding »), livraison offerte Pays-Bas et Belgique, réponses par e-mail et sur son WhatsApp, pas de Royaume-Uni pour ce test (douane). Prix de la fiche FR : 1 290 € TTC, consigne 99 €, 1 075 € HT pour les garages avec n° de TVA UE.
- **Devis, pas panier** : le panier et le paiement sont en français. Le client envoie VIN + e-mail ; l'équipe répond en anglais avec un lien de paiement.
- **Lead** : `captureSource = 'landing_dsg7_en'`, badge « DSG7 page anglaise » dans `/admin/activite-panier`, ajouté partout où les autres landings le sont (modèle, relances exclues, file de travail, Ringover, remontée Google Ads). L'e-mail interne indique en tête : répondre EN ANGLAIS. Accusé de réception client en anglais, pas de SMS (modèle en français).
- Tests : `tests/unit/landing-en-dsg7-mechatronic.test.js`.
- **Refonte le soir même** : Killian trouvait la page « trop IA ». Nouvelle page conçue avec ChatGPT (design neutre, sans la charte du site, logo texte « autoliva. ») : fiche produit technique, prix total affiché (1 389 € consigne comprise), test sur banc et vidéos YouTube, retour de l'ancienne pièce gratuit (étiquette prépayée), garantie 2 ans pièce + transports aller-retour (hors main-d'œuvre), paiement iDEAL / Bancontact / carte / SEPA via Mollie, offre garages, 13 questions-réponses. Le banc n'est décrit que comme un test fonctionnel des électrovannes.

## 2026-11-21 — Pied de page : lien vers LEDVROOM

ledvroom.com (éclairage LED auto et moto, ouvert le 8 novembre 2026) n'a aucun lien entrant : le 21 novembre, Search Console y comptait 384 pages indexées et 33 502 « détectées, actuellement non indexées ». Un lien depuis autoliva.com donne à Google une raison de plus de l'explorer.

- **Lien « LEDVROOM — éclairage LED auto et moto »** en bas de la colonne « Informations » du pied de page (`views/partials/footer.ejs`), vers `https://ledvroom.com/`, dans un nouvel onglet. Suivi par les robots (pas de `nofollow`), et sans `noreferrer` pour que les visites venues d'ici restent visibles dans les statistiques de LEDVROOM.
- **Pages françaises seulement** : LEDVROOM n'existe qu'en français, le lien n'apparaît ni sur `/de/…` ni dans le tunnel allemand. La clé `footer.sisterSiteLedvroom` existe quand même dans `de.json`, les deux fichiers de langue devant garder les mêmes clés.
- **Référence de `politique-indexation.test.js` réenregistrée** (`SEO_REFERENCE_ECRIRE=1`), ce test comparant chaque lien des pages témoins. Diff relu : sur 53 pages témoins, 29 pages françaises gagnent ce lien et rien d'autre ; les 24 autres (pages allemandes, sitemaps, redirections) sont identiques.

## 2026-11-19 (soir) — Connecteur MCP : les leads (lire, chercher, noter, planifier)

Demande de Killian : « pour récupérer les leads ou traiter, tu voudrais pas utiliser le connecteur ? ». Le connecteur ne voyait que les ventes, le SAV et les commandes : les leads se lisaient en pilotant le back-office dans un navigateur.

- **`listLeads`** : la file « À traiter », onglet par onglet, calculée par `services/leadWorkQueue.js` (mêmes onglets, même ordre, mêmes compteurs que le back-office). Avec `search` : tous les leads, ouverts ou clos ; une plaque ou un VIN est trouvé quelle que soit son écriture (« FL-776-JS », « FL776JS », « HF.713.EA »), y compris dans les notes — c'est ce qui permet de voir qu'un client a déjà été traité avant de redemander un prix.
- **`getLead`** : un lead complet — demande, étape, prochaine action, toutes les notes, journal des messages (`services/leadCommunications.js`), dossier devis.
- **`addLeadNote`** : note interne signée « Claude (connecteur) ». Ne fait pas remonter le lead.
- **`setLeadNextAction`** : la prochaine action, exactement comme « Planifier » — la route et l'outil passent par la même fonction, `leadWorkController.poserProchaineAction`. N'attribue pas le dossier, refuse un dossier gagné ou perdu.
- Rien n'est jamais envoyé au client par le connecteur. Pas de numéro de téléphone dans les réponses. Les outils déclarent leurs annotations MCP (`readOnlyHint`).
- Tests : `tests/integration/mcp-leads.test.js` (file, recherche, écritures, refus, aucun téléphone, aucune autre collection touchée).

## 2026-11-19 — Leads à traiter : « Attente fournisseur » et « À valider (Killian) »

Demande de Killian : « est-ce que dans les leads à traiter, on devrait mettre de nouveaux statuts ? par exemple en attente devis fournisseur ». Le même jour, une demande de prix déjà envoyée par Lucas à Inter-matic avait été renvoyée une heure plus tard pour le même véhicule : l'attente n'était écrite que dans une note, rien ne se voyait dans la liste.

- **Deux nouvelles prochaines actions** : `wait_supplier` (« Attendre la réponse du fournisseur ») et `to_validate` (« À valider par Killian »). La route `POST /admin/api/leads/:id/prochaine-action` les accepte comme les autres (`{ type, quand, note }`).
- **Deux nouveaux onglets**, juste après « Devis à préparer » : « Attente fournisseur » (jaune) et « À valider » (rose), avec leur étape (« Attente fournisseur », « À valider (Killian) »). Un dossier y va dès que l'attente est posée, même si le client n'a pas encore été contacté (on lui répond avec le prix), et il y reste même si l'attente traîne (ni « En retard », ni « Anciens »).
- **Bouton principal** : « Envoyer le devis » (ou « Préparer le devis » pour un dossier de l'atelier, « Appeler le client » sans email) quand le fournisseur est attendu ; « Voir le dossier » quand Killian doit valider.
- **Fiche** : menu « Reporter » → « En attente chez nous » : « Prix demandé au fournisseur · réponse à voir demain » et « À valider par Killian · demain », en un clic. Les deux choix sont aussi dans la fenêtre « suite » (Noter l'appel / Planifier).
- **Un devis envoyé depuis l'atelier termine ces deux attentes** (`ACTIONS_SOLDEES_PAR_UN_DEVIS`), comme « Préparer le devis ».
- Guide « Comment ça marche » mis à jour.
- Tests : `tests/unit/leads-attentes.test.js` ; liste des actions soldées dans `tests/unit/leads-devis-envoye.test.js` ; route + onglets dans `tests/integration/file-de-travail-leads.test.js`.

## 2026-11-18 (soir) — Leads à traiter : refonte en « boîte mail » (liste à gauche, client à droite)

Maquette faite par ChatGPT après avoir refait lui-même le parcours de l'employé sur 7 captures du vrai écran. Ses reproches : pas de point de départ évident, 956 « en retard » mêlant les vieux dossiers, cartes trop grandes (3 ou 4 clients par écran), boutons éparpillés (le dossier devis caché dans « ⋯ »), deux fenêtres presque identiques (résultat d'appel, planifier), étiquettes mélangées, détail qui commence par les outils au lieu de l'historique.

- **Liste à gauche** en lignes courtes : nom, urgence (« Retard 2 h », « Avant 10:15 », « 14:00 », « ven. 20/11 »), pièce et véhicule, qui s'en occupe et d'où vient la demande. Mêmes groupes et même ordre de travail qu'avant. ~10 clients visibles d'un coup au lieu de 3–4.
- **Client sélectionné à droite** : qui et quoi (pièce, véhicule, plaque, VIN, dossier devis, prix), puis un grand encadré **« La prochaine action »** avec le bouton principal, « Copier le n° », « Appel terminé », « Planifier », qui s'en occupe, le dernier appel et ce que le client a fait du devis (ouvert, PDF consulté, clic sur « payer »). Dessous : Email, SMS, WhatsApp, Atelier devis, Fournisseur, Autres actions.
- **Onglets** Suivi & notes (messages et notes sur une seule ligne du temps, la plus récente en haut, puis la note interne), Pièce & devis (demande, panier, demande de prix fournisseur), Client & parcours (commandes, SAV, provenance, pages vues). Ils remplacent la fenêtre « Détail ».
- **Une seule fenêtre « suite »** pour « Appel terminé » et « Planifier » : 1. comment s'est passé l'appel, 2. la suite, 3. pour quand. Pas de réponse : « Le rappeler · dans 2 h » (le lendemain si déjà essayé) pré-rempli. « Perdu » demande le motif, aussi depuis « Planifier ».
- **« Enregistrer et continuer → »** enregistre et ouvre le client suivant. « Client suivant → » et les touches J / K pour passer d'un client à l'autre. Gagné / Perdu enchaînent aussi sur le suivant.
- **Bandeau sur une ligne** : les retards du jour d'un côté, les anciens dossiers (plus de 7 jours ouvrés) comptés à part ; retards par personne dans « Équipe ».
- **Téléphone** : la liste, puis la fiche en plein écran avec « ← Liste ».
- Le choix du client est gardé dans l'adresse (`?lead=…`) : un rechargement ou un lien ramène sur le même client.
- Un lien `/admin/activite-panier/:id` ouvert dans le navigateur (lien Ringover) montre la fiche du client au lieu du JSON brut.
- Simple panier ou newsletter (dans « Tous les leads ») : plus d'échéance ni de « retard » affichés, la fiche dit « Pas de demande en cours ».
- « Appel terminé → client joint → perdu » passe aussi le dossier devis en perdu (comme « Perdu… »).
- Code : `partials/lead-ligne.ejs` et `partials/lead-fiche.ejs` remplacent `partials/lead-card.ejs` ; `services/leadResume.js` (pièce / véhicule, quel que soit le formulaire) ; `libelleUrgenceCourt` dans `services/leadWork.js`. Aucune route ni règle de suivi changée.
- Tests : `tests/unit/lead-resume.test.js`, libellé court dans `tests/unit/lead-work.test.js`, page + lien direct + perdu après appel dans `tests/integration/file-de-travail-leads.test.js`.

## 2026-11-18 (après mise en ligne) — Leads à traiter : page 400 fois plus rapide, file limitée aux demandes récentes ou suivies

- À la mise en ligne, la file affichait 3 131 dossiers dont 2 901 « anciens à reprendre » : des demandes d'avril à juillet que personne n'avait jamais traitées (invisibles avant). Les compteurs « En retard » (3 101) et « Jamais contactés » (2 443) n'aidaient plus à piloter.
- La file contient maintenant : les demandes reçues depuis moins de 45 jours ; les dossiers pris en main ou contactés depuis moins de 45 jours ; tout dossier avec une prochaine action datée, quel que soit son âge. Les plus vieilles demandes restent dans « Tous les leads » et dans la recherche.
- Le compteur « En retard » de la page Devis utilise le même périmètre.
- **Lenteur corrigée** : la page mettait 28 s à s'afficher. Le calcul des heures ouvrées passait par `Intl.DateTimeFormat` pour chaque jour parcouru (3 000 dossiers vieux de plusieurs mois). `services/heuresOuvrees.js` calcule maintenant l'heure d'été par sa règle européenne et compte les jours en entiers : 3 200 dossiers en 45 ms au lieu de 21 s, résultats identiques (vérifié sur 20 000 instants contre l'ancien calcul).
- Tests : `tests/integration/file-de-travail-leads.test.js` (demande de 60 jours jamais traitée → hors file mais retrouvable ; vieille demande avec prochaine action → dans la file) ; `tests/unit/heures-ouvrees.test.js` (même résultat que le calcul Intl sur 5 000 instants, 3 000 dossiers en moins d'une seconde).

## 2026-11-18 — Leads : une seule file de travail, aucune demande oubliée

Analyse menée en trois tours avec ChatGPT (audit, fonctionnement cible, plan final), puis réalisée ici.

### Constat (18/11/2026)
- « Leads à relancer » → « À traiter » excluait exprès les demandes des landings moteurs/boîtes/ponts. Dans « Devis moteurs & boîtes », 197 dossiers sur 200 étaient « Nouveau », dont 185 venus de Google Ads : personne ne les traitait.
- La page Devis s'arrêtait à 200 dossiers (`limit(200)` sans page suivante) et ses compteurs étaient calculés sur ces 200 seulement.
- 211 des 615 leads « À traiter » étaient un robot du formulaire de blog (numéro +1, aucun véhicule, message absurde), qui recevait en plus un email de confirmation.
- « Contacté » faisait sortir un client de la file, même s'il n'avait encore rien décidé.
- Le message type d'un devis pont / boîte de transfert parlait de « moteur ».

### Leads à traiter (/admin/activite-panier)
- **Une seule file** pour toutes les vraies demandes : devis fiche produit, landings moteurs/boîtes/ponts/2→5 places, contact, article de blog, appel manqué, lead manuel. Les simples passages (panier sans demande, newsletter, compte, popup) restent dans « Tous les leads » ; un panier entre dans la file dès qu'un commercial s'en occupe.
- **Groupes, dans l'ordre de travail** : Nouvelles demandes (réponse dans l'heure ouvrée), En retard, Rappels et relances du jour, Devis à préparer, Planifiés (replié), Anciens dossiers à reprendre (retard > 7 jours ouvrés, replié). Échéances calculées AVANT découpage en pages.
- **Chaque affaire ouverte a une prochaine action datée** (`nextAction`) : posée par le commercial, sinon déduite (60 min ouvrées pour une nouvelle demande, 2 jours ouvrés après le dernier contact, 3 jours ouvrés après l'envoi d'un devis). Heures ouvrées : lun–ven 9–12 h / 14–18 h, Paris, hors fériés (`services/heuresOuvrees.js`).
- **Nouvelle carte** : urgence, étape, client, besoin, qui s'en occupe, dernier appel, prochaine action, et UN bouton principal (Appeler / Préparer le devis / Relancer…). Le reste est dans « Autres ».
- **« Appeler »** copie le numéro, lance l'appel et ouvre « Résultat de l'appel » : joint / pas de réponse / messagerie / mauvais numéro, puis la suite obligatoire (devis, rappel le…, attend des infos, va payer, perdu + motif). Pas de réponse = rappel posé tout seul (2 h, puis le lendemain) + SMS « J'ai essayé de vous joindre » proposé.
- **Prendre un dossier** (« Non pris — je m'en occupe ») : atomique ; reprendre le dossier d'un collègue demande confirmation.
- **Gagné** exige la case « le client a payé » (carte, virement, espèces, acompte). **Perdu** exige un motif (9 motifs). Un dossier perdu passe aussi en perdu dans la page Devis.
- **Bandeau** : en retard, jamais contactés, à faire aujourd'hui, délai médian de 1re réponse sur 30 jours (minutes ouvrées) et % rappelés dans l'heure, retards par personne.
- Bouton « Appeler » proposé uniquement quand le client a fait une demande (règle du 11/08/2026 sur le démarchage téléphonique).
- Les leads archivés (robots, dossiers archivés) sont hors liste et hors compteurs ; la recherche les retrouve toujours.
- Menu : « Leads à relancer » devient « Leads à traiter » (même adresse).

### Devis moteurs & boîtes (/admin/devis-moteurs)
- Pagination 50 par page, plus de plafond ; compteurs calculés sur toute la base ; nouveau compteur « En retard ».
- Tri par défaut = le plus urgent (même calcul et même ordre que la file) ; « les plus récents » reste disponible.
- Colonne « Prochaine action » (urgence, action, qui) ; colonne « Étape » ; stock et marge regroupés pour tenir sur un écran 13 pouces.
- Bouton « Supprimer » retiré de la liste (reste dans le dossier).
- Message type du devis pont / différentiel / boîte de transfert : « la pièce », contrôle jeu/denture/étanchéité, au lieu de « le moteur », compression, endoscopie.

### Anti-robots du formulaire de blog
- `leadSpamFilter.signauxBlog` : numéro hors des pays desservis + aucun véhicule/VIN/plaque = robot (deux signaux, jamais un seul). Mesuré sur les 230 leads « Article blog » des 90 derniers jours : 209/209 robots, 0 vrai demandeur touché. Champ-piège `website` ajouté aux deux formulaires.
- Un robot reçoit « ok » mais rien n'est créé et aucun email ne part.
- Migration au démarrage `archiveBlogSpamLeads` (une seule fois) : range les robots déjà en base, jamais un lead sur lequel quelqu'un a travaillé. `scripts/archive-spam-leads.js` connaît aussi ce filtre.

### Données
- Nouveaux champs du lead : `nextAction {type, dueAt, note, setByName, setAt}`, `takenBy/takenByName/takenAt`, `lostReason`, `lastCallOutcome`. Aucune reprise de données : les anciens dossiers reçoivent une échéance calculée à la lecture.
- Compatibilité : « J'ai appelé » pose toujours `manualStatus = contacted` (coupe les relances panier comme avant) ET une prochaine action. Crons, Ringover, webhooks Mollie et modèles de messages inchangés.

### Tests
- `tests/unit/lead-work.test.js`, `tests/unit/heures-ouvrees.test.js`, `tests/unit/lead-spam-blog.test.js`, `tests/integration/file-de-travail-leads.test.js` (file, appel, prise en charge, planification, perdu/gagné, pagination à 231 dossiers, robots du blog).
- `tests/integration/lead-search.test.js` : un simple panier n'est plus dans « À traiter », il reste dans « Tous ».

### À confirmer (non modifié)
- Durée de garantie : le PDF et l'email disent 12 mois (reconditionné) / 6 mois (occasion), la landing « 6 mois à 2 ans selon la pièce ».

## 2026-11-12 — Admin : ajouter une photo à une fiche n'efface plus l'ancienne (PR #323)

### Backend
- **Correction** : dans la fiche produit de l'admin, ajouter une photo la mettait à la place de la photo principale et effaçait l'ancienne principale du stockage (perte définitive). Maintenant la photo ajoutée va en fin de galerie et la principale reste. Une photo n'est effacée du stockage que si la fiche ne l'utilise plus.
- **Nouveau** : une étoile « définir comme principale » sur chaque photo, et l'ordre de toutes les photos, principale comprise (glisser-déposer ou flèches). L'écran envoie cet ordre dans un champ caché `mediaOrder`. Sans JavaScript, les champs `imageUrl` / `galleryUrls` servent comme avant.
- Deux défauts de la PR corrigés avant la mise en ligne :
  - le serveur ne recevait pas `mediaOrder`, donc l'ordre choisi était ignoré (une photo ajoutée puis mise en principale avant d'enregistrer ne le devenait pas) ;
  - le script de la page plantait au chargement (`FIELD_REVIEW_DEFS` lu avant d'exister), ce qui coupait le panneau « champs à revoir » (0 au lieu du vrai nombre).
- **Photos partagées entre fiches** : plusieurs fiches peuvent utiliser le même fichier (« Dupliquer » copie les adresses des photos ; l'import JSON réutilise une photo déjà téléchargée depuis la même adresse). Retirer une photo d'une fiche, supprimer une fiche ou supprimer plusieurs fiches d'un coup effaçait le fichier même si une autre fiche l'affichait encore. Un fichier n'est maintenant effacé que si aucune autre fiche ne l'utilise (`effacerPhotosSansAutreFiche`).

### Tests
- `tests/integration/photos-fiche-admin.test.js` passe par le vrai contrôleur. Il vérifie : ajout sans ordre (principale gardée, rien d'effacé), ordre envoyé (la photo ajoutée devient la principale), photo retirée (elle seule est effacée), photo partagée avec une autre fiche (gardée à la modification, à la suppression d'une fiche et à la suppression groupée). Il échoue sur l'ancien code et sur la PR non corrigée.
- Parcours complet dans un navigateur (sur une copie locale, pas en ligne) : ajout, étoile, ordre, retrait, ajout puis étoile avant d'enregistrer. Aucune erreur JavaScript.

## 2026-11-12 — Recherche : une référence écrite avec des espaces retrouve sa fiche (PR #392)

- `0am 325 025 d 000`, écrite comme sur l'étiquette, ne trouvait pas la mécatronique DQ200 : la lettre de variante `d` était perdue au recollage. La référence est maintenant recollée à partir de tous les morceaux tapés, 10 au plus (`services/productListingService.filtreTexteRepli`).
- Test : `tests/unit/recherche-references-catalogue.test.js`.

## 2026-11-11 — Admin : l'adresse d'une catégorie ne change plus quand on l'enregistre

### Backend
- **Correction** : enregistrer une catégorie dans l'admin recalculait son adresse depuis son nom, même sans la renommer. Le 11/11/2026 au soir, changer l'ordre de « Mécatroniques & calculateurs » a fait passer `/categorie/mecatroniques` à `/categorie/mecatroniques-calculateurs` : l'ancienne adresse redirigeait, mais le texte de la famille ne s'affichait plus et `/categorie/transmission-mecatronique` répondait 404. L'adresse ne change plus que si le nom change, ou si elle est saisie.
- **Nouveau champ « Adresse de la page »** dans la fiche d'une catégorie principale (admin → Catégories → Modifier) : `/categorie/<adresse>`. Une adresse déjà prise par une autre catégorie est refusée. L'ancienne adresse redirige vers la nouvelle ; revenir à une ancienne adresse la retire des redirections.
- Une ancienne adresse de la table de redirections (`transmission-mecatronique`…) suit sa catégorie si celle-ci a été renommée depuis.
- Les redirections de catégories gardent les paramètres de l'adresse (`gclid`, `utm_…`) : une annonce qui vise une ancienne adresse garde son suivi.

### Tests
- `tests/integration/audit-seo-novembre.test.js` : le cas réel (ordre et menu changés, nom identique → adresse gardée ; il échoue sur l'ancien code), adresse saisie, retour à l'ancienne adresse, adresse déjà prise, paramètres gardés.
- `tests/unit/redirections-categories.test.js` : cible de la table renommée.

### Mise en service
- Après le déploiement : dans l'admin, remettre l'adresse de « Mécatroniques & calculateurs » à `mecatroniques`.

## 2026-11-11 — SEO : 50 fiches remises dans Google (lot 1), adresses des nouvelles fiches sans lettres cassées

Audit SEO du 11/11/2026 (problèmes 3 et 13). S'applique après « pages des familles prioritaires et liens depuis le blog » (même date).

### Backend
- **Lot 1 : 50 fiches rouvertes à Google.** Les fiches cachées par la liste du plan (« sans signal ») ne sortaient sur aucune recherche, même la référence exacte. Nouvelle liste `data/seo/listes/products-fr-rouverts.tsv` : `scripts/generer-index-policy.js` retire ces fiches de `produits.noindex` (11 125 → 11 075) et les note dans `produits.rouverts`. La liste du plan ne change pas. Le script refuse une fiche absente de la liste du plan, un SKU différent, un lot manquant, un doublon ou une copie distrimotor (DM-, toujours retirée par son préfixe).
- Choix du lot 1 (relevé en ligne le 11/11/2026 sur les 229 fiches cachées des familles prioritaires : toutes en stock, avec prix, 136 à 248 mots de description) : les 13 mécatroniques et calculateurs de boîte, 17 boîtes de transfert et coupleurs, 20 ponts et différentiels — marques et modèles vendus en France d'abord (BMW, Mercedes, Toyota, Nissan, Kia, Hyundai, Mini). Écartées : les 8 fiches dont la référence a déjà une fiche ouverte, la fiche « différentiel avant » Nissan 331004BA0C (même référence que la boîte de transfert rouverte), et les modèles hors marché français (Hilux Vigo, Fortuner, Hiace, Buick, Lincoln…). Lots suivants : 50 toutes les deux semaines si la Search Console reste stable.
- **Adresses des nouvelles fiches** (`services/slugNouvelleFiche.js`) : à la création dans l'admin et à l'import JSON, un slug fourni aux accents cassés (`diff-rentiel`, `arri-re`, `bo-te`, `r-ducteur`, `m-catronique`) reprend la forme juste des mots du nom (`differentiel`, `arriere`, `boite`…). Sans slug fourni : le slug du nom, accents retirés, comme avant. Les fiches existantes gardent leur adresse (une fiche n'a pas de redirection depuis un ancien slug).

### Non modifié
- Politique de retour dans les données produit (problème 11 de l'audit) : elle est déjà déclarée une fois, au niveau de l'entreprise (`services/organisationSchema.js`, accueil et /notre-histoire), forme acceptée par Google. La répéter dans chaque offre déclarerait aussi un droit de retour sur les pièces programmées au VIN, qui en sont exclues.

### Tests
- `tests/unit/slug-nouvelle-fiche.test.js` (3 cas, slugs réels du site).
- `tests/unit/politique-indexation.test.js` : liste du plan = fiches retirées + rouvertes ; les 50 rouvertes restent indexables sous les 64 combinaisons de SEO_PRUNE ; le générateur refuse les lignes douteuses.
- `tests/integration/audit-seo-novembre.test.js` : une fiche importée avec un slug cassé naît avec une adresse propre.

### Mise en service
- Aucune variable d'environnement nouvelle, aucune migration. Après la mise en ligne, les 50 fiches passent en « index, follow » et entrent dans `sitemap-products.xml` ; demander l'indexation de quelques-unes dans la Search Console.

## 2026-11-11 — SEO : pages des familles prioritaires et liens depuis le blog

Audit SEO du 11/11/2026 (problèmes 4 et 8). S'applique après « titres sans « … », anciennes catégories redirigées, pages 2+ ouvertes » (même date).

### Backend
- **Pages catégorie des trois familles prioritaires** (`/categorie/ponts-differentiels`, `/categorie/boites-de-transfert`, `/categorie/mecatroniques`) : title et description écrits pour la recherche (« Pont arrière et différentiel reconditionnés | Autoliva », « Boîtes de transfert reconditionnées BMW, Mercedes, Porsche », « Mécatronique DSG et calculateur de boîte reconditionnés »), H1 avec « reconditionnés », texte d'introduction (reconditionnement, marques couvertes, comment trouver la bonne pièce), boutons vers le devis, et FAQ de 5 questions avec ses données FAQPage. Introduction et FAQ en page 1 seulement. Avant : « Ponts & différentiels - Pièces auto », un H1 nu, puis la grille.
- Le texte vit dans `data/seo/pages-familles.json` (lu par `services/pagesFamilles.js`), pas en base : il est relu par un test avant chaque mise en ligne. Mêmes règles que `claims-policy.json` : ni ISO 9001, ni « notre atelier », ni durée de garantie générale (« indiquée sur chaque fiche »), ni paiement en plusieurs fois, ni délai promis. Français seulement (la couche allemande est hors de Google).
- Les titles des catégories ne copient pas ceux des pages de devis `/ponts-differentiels` et `/boites-de-transfert` (landings Ads, inchangées) : la catégorie vise « reconditionné » et les marques, la page de devis « échange standard ».
- **Blog → familles** : chaque article d'une famille prioritaire (catégorie de l'article, sinon son titre : DQ200, ATC, différentiel…) se termine par un lien vers sa page catégorie (« Voir tous nos ponts et différentiels reconditionnés »…). Sur 40 articles relus, un seul faisait ce lien.

### Frontend
- `products/index.ejs` : sur mobile, seul le premier paragraphe de l'introduction s'affiche, la suite derrière « Lire la suite » (sans JavaScript), pour garder les produits près du haut de l'écran. Sur ordinateur, tout le texte est visible.
- `blog/show.ejs` : lien de famille entre le texte et l'encart de fin d'article.

### Tests
- `tests/unit/pages-familles.test.js` (8 cas) : longueurs (title ≤ 60 servi tel quel, description 120–160, introduction 80–250 mots), allégations interdites, liens, FAQPage, français seulement, famille d'un article.
- `tests/integration/audit-seo-novembre.test.js` : 2 cas de plus sur la vraie application (catégorie « ponts » page 1 et page 2, lien de fin d'article).
- `tests/fixtures/seo/rendu-avant-politique.json.gz` réenregistré : 3 pages différentes, toutes voulues — le title et les 2 boutons de `/categorie/boites-de-transfert`, le lien de famille de 2 articles (DQ200, boîte de transfert Audi Q3).

### Mise en service
- Aucune variable d'environnement nouvelle, aucune migration. Après la mise en ligne : demander l'indexation des trois catégories dans la Search Console.

## 2026-11-11 — SEO : titres sans « … », anciennes catégories redirigées, pages 2+ ouvertes

Audit SEO du 11/11/2026 (problèmes 2, 5 et 6, consigne 8).

### Backend
- **Titres sans « … »** : nouvelle règle commune `services/titreSeo.js`, utilisée par les fiches, le blog, les catégories et les pages véhicule. Le titre est coupé entre deux mots, jamais au milieu, sans « … » ; la référence de la pièce (2462800200, CV6W-4000-DB…), les codes défaut (P17BF) et le code écrit après « — » (code boîte HNE) ne sont jamais coupés. Sur une fiche, « | Autoliva » saute plutôt que le texte ; sur un article, il reste tant que le texte coupé reste parlant. « échange standard » ne saute que s'il faut gagner de la place. Avant : 8 fiches sur 10 testées perdaient leur référence.
- **Anciennes adresses de catégories** : `/categorie/transmission-pont-differentiel`, `-mecatronique`, `-boite-de-transfert`, `-boite-de-vitesses` et 11 autres répondaient 404 (15 relevées dans la Search Console). Elles répondent maintenant 301 vers la catégorie qui les remplace (`data/seo/redirections-categories.json`, `services/redirectionsCategories.js`), y compris avec une queue parasite et sous `/de`. Une cible absente ou désactivée n'est jamais servie (404 conservé). Même règle pour le segment catégorie des pages `/pieces-auto/<marque>/<modèle>/<catégorie>`.
- **Renommer une catégorie dans l'admin** garde l'ancien slug (`Category.slugAliases`) : l'ancienne adresse redirige automatiquement. Correction au passage : le texte SEO d'une catégorie ne s'enregistrait pas quand il était le seul champ modifié.
- **Pages 2 et suivantes des catégories indexables** : canonique sur elles-mêmes (déjà le cas), « – page N » dans le title et la description, hreflang sur elles-mêmes. Avant, 316 des 340 ponts n'étaient listés que sur des pages en noindex. Un filtre au-delà de la catégorie (tri, prix, véhicule…) garde le noindex.
- Pages 404 et 500 en « noindex, follow » (elles disaient « index, follow »). `robots.txt` ne cite plus `/_next/` (le site n'utilise pas Next.js).

### Tests
- `tests/unit/titres-seo.test.js` (10 cas, titres réels du site), `tests/unit/redirections-categories.test.js` (5 cas), `tests/integration/audit-seo-novembre.test.js` (5 cas sur la vraie application : 301, 404 noindex, page 2, titre de fiche, robots.txt).
- `tests/fixtures/seo/rendu-avant-politique.json.gz` réenregistré (SEO_PRUNE absent) : 10 différences, toutes voulues — 6 titres sans « … », la ligne `/_next/` de robots.txt, et la balise robots de 3 pages 404.

### Mise en service
- Aucune variable d'environnement nouvelle, aucune migration. Le champ `slugAliases` naît vide.

## 2026-10-12 — Connecteur MCP : les autorisations survivent aux redémarrages

### Backend
- **Correction** : les codes et jetons OAuth du connecteur (`/oauth/*`) vivaient en mémoire dans `app/src/mcp/oauth.js`. Chaque déploiement ou redémarrage Render les effaçait, et Claude perdait l'accès jusqu'à une reconnexion manuelle (constaté le 12/10 au matin, juste après la mise en ligne de la demande n° 429). Ils sont maintenant gardés dans MongoDB, nouveau modèle `McpOAuthToken`.
- Seule l'empreinte SHA-256 de chaque jeton est stockée : une copie de la base ne donne accès à rien.
- Expiration gérée par MongoDB (index TTL sur `expiresAt`) et vérifiée à chaque lecture. Codes : 5 min, à usage unique. Jetons d'accès : 30 jours. Jetons de rafraîchissement : 90 jours, remplacés à chaque usage (ils n'expiraient pas avant, mais disparaissaient au premier redémarrage).
- Base indisponible : le connecteur répond **503 + `Retry-After`** au lieu de 401, pour que Claude réessaie au lieu de jeter son autorisation. Sans jeton, la réponse reste 401 (Claude doit pouvoir découvrir la page de connexion). Le secret statique `MCP_BEARER_TOKEN` ne dépend pas de la base.
- Une signature de consentement de mauvaise longueur faisait lever `timingSafeEqual` : elle est maintenant refusée proprement (400), et les routes OAuth devenues asynchrones ont un filet qui empêche une requête malformée d'arrêter le processus.
- Aucune dépendance ajoutée, aucune variable d'environnement nouvelle. La collection `mcpoauthtokens` se crée seule.

### Tests
- `app/tests/integration/mcp-oauth-persistance.test.js` (10 cas) : parcours complet de Claude (consentement, code PKCE, jeton), **redémarrage simulé puis même jeton toujours accepté**, rafraîchissement à usage unique, code à usage unique, jeton expiré refusé, aucun jeton en clair en base, index TTL présent, signature malformée, base coupée (503 puis retour à la normale). Sur l'ancien code, le test du redémarrage échoue.

### Mise en service — côté Killian
1. Fusionner et laisser Render redéployer.
2. Reconnecter **une dernière fois** le connecteur dans Claude : les autorisations d'avant étaient en mémoire, ce déploiement les efface comme les précédents. Les suivants ne les toucheront plus.

## 2026-10-12 — Connecteur MCP : lecture du SAV et des commandes

### Backend
- **Nouveau** : quatre outils en **lecture seule** sur le connecteur MCP existant (`/mcp`) : `listSavTickets`, `getSavTicket`, `getSavAttachment`, `getOrder`. Documentation : [`app/src/mcp/README.md`](../app/src/mcp/README.md).
- `getSavAttachment` rend les photos (réduites à 1400 × 2400 px quand elles dépassent 2 Mo) et les pages JPEG d'un PDF scanné. Le texte d'un PDF n'est jamais lu : un PDF « texte » est annoncé illisible plutôt que deviné, un PDF mixte porte un avertissement.
- `services/savAgentService.js` : filtres ajoutés à la file (`open_only`, `awaiting`, `search`) et champs ajoutés à chaque ticket (`created_at`, `waiting_on`, dates du dernier message). Ajouts seulement : l'API « agent » (`/admin/api/sav/agent`) répond comme avant quand ces paramètres sont absents (vérifié par test).
- **Correction** dans cette même API : `?status[$ne]=x`, `?motif[...]`, `?team[...]` et `?assignee[...]` passaient tels quels dans la requête Mongo (injection d'opérateur, derrière la clé d'API). Seules les chaînes sont désormais acceptées.
- Aucune dépendance ajoutée, aucune variable d'environnement nouvelle, aucune migration.

### Sécurité
- Aucun outil n'écrit en base (vérifié par test : état de la base identique avant et après tous les appels).
- Pas de champ téléphone, adresse postale, prix d'achat, réponse brute de paiement ni contenu de fichier de commande dans les réponses. Les textes libres (messages, notes internes) sont rendus tels quels.
- `getSavAttachment` refuse tout fichier qui n'est pas rattaché au ticket nommé (autre ticket, fichier interne, identifiant inconnu : même réponse).
- **Fichiers piégés** (les pièces jointes viennent des clients) : aucun PDF n'est ouvert avec une bibliothèque, aucune image n'est décodée sans que ses dimensions aient été lues dans l'en-tête, la réduction se fait dans un fil séparé avec file d'attente et délai. Détail dans le README du connecteur.
- Connecteur : comparaison du jeton à temps constant, lot JSON-RPC plafonné à 10 messages, page d'autorisation OAuth mise à jour (elle annonce maintenant le SAV et les commandes).
- ⚠ Le jeton `MCP_BEARER_TOKEN` donne désormais accès à des données personnelles de clients. Le faire tourner s'il a circulé, et éviter la variante « jeton dans l'URL ».

### Tests
- `app/tests/integration/mcp-sav-lecture.test.js` (16 cas) et `app/tests/unit/mcp-sav-outils.test.js` (13 cas), dont : base identique avant et après tous les appels (fichiers compris), image de 12 000 × 12 000 px refusée sans allocation, PDF qui se dilaterait en 200 Mo lu sans rien décompresser, PDF de 4 Mo de flux vides lu en temps linéaire.

### Mise en service — côté Killian
1. Fusionner et laisser Render redéployer.
2. Vérifier que `MCP_BEARER_TOKEN` est bien renseigné sur Render (sinon le connecteur répond 503).
3. Ajouter (ou reconnecter) le connecteur `https://autoliva.com/mcp` dans Claude : les quatre nouveaux outils apparaissent.

## 2026-05-13 — API d'import blog server-to-server + refonte skill SEO en orchestrateur

### Backend
- **Nouveau** : endpoint `POST /api/blog/import-from-url` (Bearer auth, server-to-server). Permet à un orchestrateur d'importer un BlogPost à partir d'une URL pointant vers un fichier markdown + métadonnées JSON. Documentation : [`docs/blog-import-api.md`](./blog-import-api.md).
- **Refacto** : logique métier de création/upsert de BlogPost extraite dans `src/services/blogPostService.js` (DRY entre form admin et API import). Aucune régression sur le form HTML `POST /admin/blog/nouveau`.
- **Tests** : 10 cas d'intégration ajoutés dans `app/tests/integration/blog-import.test.js`. Lancer via `npm test` (utilise `node --test`, pas de framework externe). Test runner natif Node 18+, fixtures HTTP locales auto-démarrées.

### Sécurité
- Protection **SSRF** sur l'endpoint d'import : rejette les URLs vers hôtes privés (`127.x`, `10.x`, `192.168.x`, etc.) avec anti-DNS-rebinding par résolution serveur. HTTPS obligatoire en prod.
- Auth Bearer avec comparaison à **temps constant** (`crypto.timingSafeEqual`).
- Limites : markdown max 200 KB, body JSON max 256 KB, timeout fetch 15s.

### Configuration
- Nouvelle variable d'env : `BLOG_IMPORT_API_TOKEN` (cf. `app/.env.example`). Génération : `openssl rand -hex 32`.
- Sur Render : ajouter la variable dans le service web `car-parts-france-fr-refonte` puis redémarrer.

### Skill SEO (`~/.claude/skills/generateur-article-seo/SKILL.md`)
- **Refonte** : ajout du **mode orchestrateur** pour générer N cocons en parallèle via sous-agents `Task`. L'orchestrateur expose les markdowns via tunnel cloudflared puis appelle l'API import-from-url. Coût contexte des sous-agents réduit (pas de markdown 12-20 Ko dans les commandes JS).
- Mode interactif (1 cocon par conversation) inchangé — continue d'utiliser la méthode form classique.
- Anciennes sections "Mode autonome" remplacées par "Mode orchestrateur" avec workflow détaillé (étapes A à E), variables d'env requises, anti-patterns.

### Fichiers ajoutés
- `app/src/services/blogPostService.js`
- `app/src/routes/api/blogImport.js`
- `app/tests/integration/blog-import.test.js`
- `docs/blog-import-api.md`
- `docs/CHANGELOG.md`

### Fichiers modifiés
- `app/src/app.js` — montage du router `/api/blog`
- `app/src/controllers/blogAdminController.js` — délégation au service
- `app/.env.example` — ajout `BLOG_IMPORT_API_TOKEN` + `SAV_API_TOKEN`
- `app/package.json` — script `npm test`
- Skill `generateur-article-seo/SKILL.md` (hors repo, dans `~/Library/Application Support/Claude/...`)

### Migration
Aucune migration de données nécessaire. Le déploiement consiste à :
1. Merger la PR sur main → Render redéploie automatiquement
2. Ajouter `BLOG_IMPORT_API_TOKEN` dans l'env Render → restart
3. Mettre à jour l'env du scheduled task SEO Cowork avec la même valeur
