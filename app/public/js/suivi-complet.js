/* Suivi des visiteurs (voir src/services/suiviComplet.js).
 *
 * Note : pages vues, clics, défilement, champs remplis, formulaires, copier-
 * coller, erreurs, événements dataLayer, temps actif, performances, appareil,
 * et enregistre la page avec rrweb pour la rejouer dans le back-office.
 * Jamais les mots de passe ni les numéros de carte.
 *
 * Niveau donné par le serveur (data-niveau de la balise) :
 *   - « complet » : essai local ou navigateur testeur, tout est noté ;
 *   - « accord » : visiteur qui a accepté « Mesure d'audience » : le texte
 *     tapé, collé ou copié n'est pas noté, pas d'empreinte, et les pages du
 *     compte et de la commande sont enregistrées sans leur texte ;
 *   - « attente » : rien du tout (ni cookie, ni envoi) tant que le visiteur
 *     n'a pas accepté ; s'il retire son accord, tout s'arrête.
 */
(function () {
  'use strict';
  if (window.__suiviComplet) return;
  window.__suiviComplet = true;

  var URL_COLLECTE = '/api/suivi/collect';
  var URL_RRWEB = '/suivi/rrweb.js';
  var TREIZE_MOIS = 395 * 24 * 3600;
  var TRENTE_MIN = 30 * 60;
  var SENSIBLE = /pass|pwd|mdp|motdepasse|cvc|cvv|csc|cc-?num|cc-?csc|cc-?exp|card-?number|cardnumber|numero-?carte|iban|bic|token|csrf|secret|otp|2fa|totp/i;
  var balise = document.currentScript;

  function demarrer(niveau) {
    var restreint = niveau === 'accord';
    var coupe = false;
    var arreterReplay = null;

    /* ---------- Identifiants ---------- */

    function lireCookie(nom) {
      var m = document.cookie.match(new RegExp('(?:^|;\\s*)' + nom + '=([^;]+)'));
      try { return m ? decodeURIComponent(m[1]) : ''; } catch (e) { return ''; }
    }
    function ecrireCookie(nom, valeur, maxAge) {
      document.cookie = nom + '=' + encodeURIComponent(valeur) + '; Path=/; Max-Age=' + maxAge + '; SameSite=Lax' + (location.protocol === 'https:' ? '; Secure' : '');
    }
    function ls(cle, valeur) {
      try {
        if (valeur === undefined) return localStorage.getItem(cle) || '';
        localStorage.setItem(cle, valeur);
      } catch (e) { return ''; }
      return valeur;
    }
    function nouvelId(prefixe) {
      var a = new Uint8Array(12);
      (window.crypto || window.msCrypto).getRandomValues(a);
      var s = prefixe;
      for (var i = 0; i < a.length; i++) s += ('0' + a[i].toString(16)).slice(-2);
      return s;
    }
    var ID_RE = /^[vsp][0-9a-f]{24}$/;

    var vidCookie = lireCookie('alt_vid');
    // Mesure d'audience : pas de copie en localStorage, un visiteur qui efface
    // ses cookies n'est pas reconnu.
    var vidLs = restreint ? '' : ls('alt_vid');
    var vid;
    var fusion = '';
    if (ID_RE.test(vidLs) && ID_RE.test(vidCookie) && vidLs !== vidCookie) {
      vid = vidLs; // cookies effacés, localStorage gardé : on reprend l'ancien
      fusion = vidCookie;
    } else {
      vid = ID_RE.test(vidCookie) ? vidCookie : (ID_RE.test(vidLs) ? vidLs : nouvelId('v'));
    }
    // Nouveau visiteur : nouvelle visite, même si un vieux cookie de session traîne.
    var nouveauVisiteur = !ID_RE.test(vidCookie) && !ID_RE.test(vidLs);
    ecrireCookie('alt_vid', vid, TREIZE_MOIS);
    if (!restreint) ls('alt_vid', vid);

    function sessionCourante() {
      var sid = nouveauVisiteur ? '' : lireCookie('alt_sid');
      nouveauVisiteur = false;
      if (!ID_RE.test(sid) || sid.charAt(0) !== 's') sid = nouvelId('s');
      ecrireCookie('alt_sid', sid, TRENTE_MIN);
      return sid;
    }
    var sid = sessionCourante();
    var pid = nouvelId('p');
    var debutPage = Date.now();

    /* ---------- File d'envoi ---------- */

    var file = [];
    var replay = [];
    var appareilEnvoye = false;
    var empreinte = '';

    function noter(type, donnees) {
      if (coupe) return;
      file.push({ type: type, t: Date.now(), url: location.href, chemin: location.pathname + location.search, d: donnees || null });
      if (file.length > 300) envoyer();
    }

    function charge() {
      var c = { v: 1, vid: vid, sid: sid, pid: pid, ev: file.splice(0), rr: replay.splice(0) };
      if (!appareilEnvoye) { c.ap = appareil(); c.fp = empreinte; appareilEnvoye = true; }
      if (fusion) { c.fusion = fusion; fusion = ''; }
      return c;
    }

    var dernierCookie = 0;
    function envoyer(finDePage) {
      if (coupe || (!file.length && !replay.length)) return;
      // La session dure tant que le visiteur est actif (30 min sans rien : nouvelle).
      if (Date.now() - dernierCookie > 10000) { dernierCookie = Date.now(); ecrireCookie('alt_sid', sid, TRENTE_MIN); }
      var c = charge();
      var texte;
      try { texte = JSON.stringify(c); } catch (e) { return; }
      if (finDePage) {
        if (texte.length < 63000 && navigator.sendBeacon) {
          navigator.sendBeacon(URL_COLLECTE, new Blob([texte], { type: 'text/plain' }));
        } else {
          try { fetch(URL_COLLECTE, { method: 'POST', body: texte, keepalive: texte.length < 63000, headers: { 'Content-Type': 'text/plain' } }); } catch (e) {}
        }
        return;
      }
      if (window.CompressionStream && window.Response && texte.length > 2000) {
        var flux = new Blob([texte]).stream().pipeThrough(new CompressionStream('gzip'));
        new Response(flux).blob().then(function (gz) {
          return fetch(URL_COLLECTE + '?z=1', { method: 'POST', body: gz, headers: { 'Content-Type': 'application/octet-stream' } });
        }).catch(function () { remettre(c); });
      } else {
        fetch(URL_COLLECTE, { method: 'POST', body: texte, headers: { 'Content-Type': 'text/plain' } }).catch(function () { remettre(c); });
      }
    }
    var essais = 0;
    function remettre(c) {
      if (++essais > 3) return;
      file = c.ev.concat(file);
      replay = c.rr.concat(replay);
    }
    var minuteur = null;
    function bientot(ms) {
      if (minuteur) return;
      minuteur = setTimeout(function () { minuteur = null; envoyer(); }, ms);
    }
    // Visiteurs (mesure d'audience) : un envoi toutes les 10 s pour ménager
    // le serveur ; testeurs : 3 s, pour voir la visite presque en direct.
    setInterval(function () { envoyer(); }, restreint ? 10000 : 3000);

    /* ---------- Appareil et empreinte ---------- */

    function gpu() {
      try {
        var c = document.createElement('canvas');
        var gl = c.getContext('webgl') || c.getContext('experimental-webgl');
        if (!gl) return '';
        var ext = gl.getExtension('WEBGL_debug_renderer_info');
        return ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) + ' — ' + gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.RENDERER);
      } catch (e) { return ''; }
    }
    var carteGraphique = restreint ? '' : gpu();

    function appareil() {
      var n = navigator;
      var cx = n.connection || n.mozConnection || n.webkitConnection;
      var mm = function (q) { try { return window.matchMedia(q).matches; } catch (e) { return false; } };
      var fuseau = '';
      try { fuseau = Intl.DateTimeFormat().resolvedOptions().timeZone; } catch (e) {}
      return {
        langue: n.language || '',
        langues: (n.languages || []).slice(0, 6),
        fuseau: fuseau,
        decalageMin: -new Date().getTimezoneOffset(),
        plateforme: n.platform || '',
        ecran: { l: screen.width, h: screen.height, dispoL: screen.availWidth, dispoH: screen.availHeight, couleurs: screen.colorDepth, orientation: (screen.orientation && screen.orientation.type) || '' },
        fenetre: { l: window.innerWidth, h: window.innerHeight },
        dpr: window.devicePixelRatio || 1,
        tactile: n.maxTouchPoints || 0,
        coeurs: n.hardwareConcurrency || 0,
        memoireGo: n.deviceMemory || 0,
        connexion: cx ? { type: cx.effectiveType || '', debitMbps: cx.downlink || 0, rttMs: cx.rtt || 0, economie: !!cx.saveData } : null,
        gpu: carteGraphique,
        sombre: mm('(prefers-color-scheme: dark)'),
        mouvementReduit: mm('(prefers-reduced-motion: reduce)'),
        pointeurFin: mm('(pointer: fine)'),
        cookies: n.cookieEnabled,
        dnt: n.doNotTrack || window.doNotTrack || '',
        automatise: !!n.webdriver,
        pdf: !!n.pdfViewerEnabled,
        installe: mm('(display-mode: standalone)')
      };
    }

    // Hachage court (cyrb53) : même appareil et même navigateur = même empreinte,
    // même en navigation privée ou après avoir effacé les cookies.
    function hacher(str) {
      var h1 = 0xdeadbeef, h2 = 0x41c6ce57;
      for (var i = 0, ch; i < str.length; i++) {
        ch = str.charCodeAt(i);
        h1 = Math.imul(h1 ^ ch, 2654435761);
        h2 = Math.imul(h2 ^ ch, 1597334677);
      }
      h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
      h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
      return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
    }
    function calculerEmpreinte() {
      var morceaux = [navigator.userAgent, navigator.language, (navigator.languages || []).join(','), screen.width + 'x' + screen.height + 'x' + screen.colorDepth,
        window.devicePixelRatio, navigator.hardwareConcurrency, navigator.deviceMemory, navigator.platform, navigator.maxTouchPoints, new Date().getTimezoneOffset(), carteGraphique];
      try { morceaux.push(Intl.DateTimeFormat().resolvedOptions().timeZone); } catch (e) {}
      try {
        var c = document.createElement('canvas');
        c.width = 240; c.height = 60;
        var x = c.getContext('2d');
        x.textBaseline = 'top';
        x.font = '16px Arial';
        x.fillStyle = '#f60'; x.fillRect(100, 1, 62, 20);
        x.fillStyle = '#069'; x.fillText('ALTIVA ® tente de toit 😀', 2, 15);
        x.fillStyle = 'rgba(102, 204, 0, 0.7)'; x.fillText('ALTIVA ® tente de toit 😀', 4, 17);
        x.beginPath(); x.arc(50, 30, 20, 0, Math.PI * 2); x.stroke();
        morceaux.push(c.toDataURL());
      } catch (e) {}
      return hacher(morceaux.join('|'));
    }
    if (!restreint) { try { empreinte = calculerEmpreinte(); } catch (e) { empreinte = ''; } }

    /* ---------- Outils ---------- */

    function texteDe(el) {
      if (!el) return '';
      var t = '';
      if (el.tagName === 'INPUT') t = (el.type === 'password' || restreint) ? (el.placeholder || '') : (el.value || el.placeholder || '');
      else t = el.innerText || el.textContent || '';
      if (!t) t = el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('alt') || '';
      if (!t && el.querySelector) { var img = el.querySelector('img[alt]'); if (img) t = img.getAttribute('alt'); }
      t = String(t).replace(/\s+/g, ' ').trim();
      return t.length > 100 ? t.slice(0, 100) + '…' : t;
    }
    function selecteur(el) {
      var parties = [];
      for (var i = 0; el && el.nodeType === 1 && i < 5; i++, el = el.parentElement) {
        var p = el.tagName.toLowerCase();
        if (el.id) { parties.unshift(p + '#' + el.id); break; }
        var cls = (typeof el.className === 'string' ? el.className : '').trim().split(/\s+/).filter(Boolean).slice(0, 2);
        if (cls.length) p += '.' + cls.join('.');
        parties.unshift(p);
      }
      return parties.join(' > ').slice(0, 250);
    }
    function libelleChamp(el) {
      var t = '';
      try { if (el.labels && el.labels[0]) t = el.labels[0].innerText; } catch (e) {}
      t = t || el.getAttribute('aria-label') || el.placeholder || el.name || el.id || '';
      return String(t).replace(/\s+/g, ' ').trim().slice(0, 80);
    }
    function estSensible(el) {
      if (!el) return false;
      if (el.type === 'password') return true;
      return SENSIBLE.test([el.name, el.id, el.getAttribute && el.getAttribute('autocomplete'), el.className].join(' '));
    }
    function valeurChamp(el) {
      if (estSensible(el)) return '••••';
      if (el.type === 'checkbox' || el.type === 'radio') return el.checked ? (el.value && el.value !== 'on' ? el.value : 'coché') : 'décoché';
      if (el.tagName === 'SELECT') { var o = el.options[el.selectedIndex]; return o ? (o.text || o.value) : ''; }
      if (el.type === 'file') return Array.prototype.map.call(el.files || [], function (f) { return f.name + ' (' + Math.round(f.size / 1024) + ' Ko)'; }).join(', ');
      var v = String(el.value || '');
      return v.length > 1000 ? v.slice(0, 1000) + '…' : v;
    }
    function hauteurPage() {
      var d = document.documentElement, b = document.body;
      return Math.max(d.scrollHeight, b ? b.scrollHeight : 0, d.clientHeight);
    }

    /* ---------- Page vue ---------- */

    var nav = null;
    try { nav = performance.getEntriesByType('navigation')[0] || null; } catch (e) {}
    function parametres() {
      var out = {};
      try {
        new URLSearchParams(location.search).forEach(function (v, k) { if (Object.keys(out).length < 30) out[k] = v.slice(0, 300); });
      } catch (e) {}
      return out;
    }
    function pageVue(mode) {
      noter('page_vue', {
        titre: document.title,
        referrer: document.referrer || '',
        parametres: parametres(),
        navigation: mode || (nav && nav.type) || 'navigate',
        fenetre: { l: window.innerWidth, h: window.innerHeight },
        hauteur: hauteurPage(),
        langue: document.documentElement.lang || ''
      });
    }
    pageVue();
    bientot(800);

    function noterPerf() {
      try {
        var n = performance.getEntriesByType('navigation')[0];
        if (!n) return;
        noter('perf', {
          ttfbMs: Math.round(n.responseStart - n.requestStart),
          domMs: Math.round(n.domContentLoadedEventEnd),
          chargeMs: Math.round(n.loadEventEnd || performance.now()),
          octets: n.transferSize || 0,
          protocole: n.nextHopProtocol || ''
        });
      } catch (e) {}
    }
    if (document.readyState === 'complete') setTimeout(noterPerf, 0);
    else window.addEventListener('load', function () { setTimeout(noterPerf, 0); });

    var lcp = 0;
    try {
      new PerformanceObserver(function (l) {
        var e = l.getEntries();
        if (e.length) lcp = Math.round(e[e.length - 1].startTime);
      }).observe({ type: 'largest-contentful-paint', buffered: true });
    } catch (e) {}

    /* ---------- Temps actif ---------- */

    var actifMs = 0;
    var derniereActivite = Date.now();
    var tic = Date.now();
    function activite() { derniereActivite = Date.now(); }
    ['mousemove', 'keydown', 'scroll', 'touchstart', 'pointerdown', 'wheel'].forEach(function (t) {
      window.addEventListener(t, activite, { passive: true, capture: true });
    });
    setInterval(function () {
      var m = Date.now();
      if (document.visibilityState === 'visible' && m - derniereActivite < 30000) actifMs += m - tic;
      tic = m;
    }, 1000);

    /* ---------- Clics ---------- */

    var derniersClics = [];
    document.addEventListener('click', function (e) {
      var cible = e.target && e.target.nodeType === 1 ? e.target : (e.target && e.target.parentElement);
      if (!cible) return;
      var el = (cible.closest && cible.closest('a,button,input,select,textarea,label,summary,[role=button],[onclick],[data-action]')) || cible;
      var m = Date.now();
      derniersClics = derniersClics.filter(function (c) { return m - c.t < 800; });
      derniersClics.push({ t: m, x: e.clientX, y: e.clientY });
      var rage = derniersClics.length >= 3 && derniersClics.every(function (c) { return Math.abs(c.x - e.clientX) < 40 && Math.abs(c.y - e.clientY) < 40; });
      var lien = el.tagName === 'A' ? (el.href || '') : '';
      noter('clic', {
        texte: texteDe(el),
        balise: el.tagName.toLowerCase(),
        type: el.type || '',
        id: el.id || '',
        selecteur: selecteur(el),
        lien: lien,
        nouvelOnglet: el.target === '_blank',
        x: Math.round(e.pageX), y: Math.round(e.pageY),
        vx: Math.round(e.clientX), vy: Math.round(e.clientY),
        fenetreL: window.innerWidth, hauteur: hauteurPage(),
        rage: rage || undefined
      });
      if (rage) derniersClics = [];
      // Un lien qui quitte la page : on envoie tout de suite.
      if (lien && el.target !== '_blank') envoyer(true);
    }, true);

    /* ---------- Défilement ---------- */

    var paliers = [25, 50, 75, 90, 100];
    var defilementMax = 0;
    var surDefilement = function () {
      var p = Math.min(100, Math.round(((window.scrollY || 0) + window.innerHeight) / hauteurPage() * 100));
      if (p > defilementMax) defilementMax = p;
      while (paliers.length && defilementMax >= paliers[0]) noter('defilement', { pourcent: paliers.shift() });
    };
    window.addEventListener('scroll', function () { clearTimeout(surDefilement.t); surDefilement.t = setTimeout(surDefilement, 200); }, { passive: true });
    setTimeout(surDefilement, 1500);

    /* ---------- Champs et formulaires ---------- */

    function estChamp(el) {
      return el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') && el.type !== 'hidden' && el.type !== 'submit' && el.type !== 'button';
    }
    function infosChamp(el, extra) {
      var d = { nom: el.name || '', id: el.id || '', type: el.type || el.tagName.toLowerCase(), autocomplete: el.getAttribute('autocomplete') || '', label: libelleChamp(el), formulaire: el.form ? (el.form.id || el.form.getAttribute('action') || '') : '' };
      if (restreint) d.rempli = !!el.value;
      else d.valeur = valeurChamp(el);
      for (var k in extra) d[k] = extra[k];
      return d;
    }
    document.addEventListener('change', function (e) {
      if (estChamp(e.target)) noter('champ', infosChamp(e.target));
    }, true);
    document.addEventListener('submit', function (e) {
      var f = e.target;
      if (!f || f.tagName !== 'FORM') return;
      var champs = {};
      var n = 0;
      Array.prototype.forEach.call(f.elements || [], function (el) {
        if (!el.name || n >= 40 || el.type === 'submit' || el.type === 'button') return;
        if ((el.type === 'checkbox' || el.type === 'radio') && !el.checked) return;
        if (restreint) champs[el.name] = el.value ? '(rempli)' : '';
        else champs[el.name] = el.type === 'hidden' && /csrf|token/i.test(el.name) ? '••••' : valeurChamp(el);
        n++;
      });
      noter('formulaire', { id: f.id || '', nom: f.getAttribute('name') || f.getAttribute('aria-label') || '', action: f.getAttribute('action') || location.pathname, methode: (f.getAttribute('method') || 'get').toUpperCase(), champs: champs });
      envoyer(true);
    }, true);

    /* ---------- Copier, coller, sélection ---------- */

    document.addEventListener('copy', function () {
      var s = String(window.getSelection ? window.getSelection() : '').slice(0, 500);
      noter('copie', restreint ? {} : { texte: s });
    }, true);
    document.addEventListener('paste', function (e) {
      var el = e.target;
      var t = '';
      try { t = (e.clipboardData || window.clipboardData).getData('text'); } catch (x) {}
      noter('colle', { champ: el && el.name ? el.name : (el && el.id) || '', texte: restreint ? undefined : (estSensible(el) ? '••••' : String(t).slice(0, 500)) });
    }, true);
    var selTimer = null;
    document.addEventListener('selectionchange', function () {
      clearTimeout(selTimer);
      selTimer = setTimeout(function () {
        var s = String(window.getSelection ? window.getSelection() : '').trim();
        var a = document.activeElement;
        if (s.length >= 3 && !(a && estChamp(a))) noter('selection', { texte: s.slice(0, 300) });
      }, 1200);
    });

    /* ---------- Onglet, fenêtre ---------- */

    document.addEventListener('visibilitychange', function () {
      noter('visibilite', { etat: document.visibilityState });
      if (document.visibilityState === 'hidden') envoyer(true);
    });
    var redimTimer = null;
    window.addEventListener('resize', function () {
      clearTimeout(redimTimer);
      redimTimer = setTimeout(function () { noter('redimension', { l: window.innerWidth, h: window.innerHeight }); }, 800);
    });

    /* ---------- Erreurs ---------- */

    var nbErreurs = 0;
    window.addEventListener('error', function (e) {
      if (nbErreurs++ > 30) return;
      var t = e.target;
      if (t && t !== window && t.tagName) {
        noter('erreur_ressource', { balise: t.tagName.toLowerCase(), src: t.src || t.href || '' });
      } else {
        noter('erreur', { message: String(e.message || ''), source: e.filename || '', ligne: e.lineno || 0, colonne: e.colno || 0, pile: e.error && e.error.stack ? String(e.error.stack).slice(0, 1500) : '' });
      }
    }, true);
    window.addEventListener('unhandledrejection', function (e) {
      if (nbErreurs++ > 30) return;
      var r = e.reason;
      noter('erreur', { message: 'Promesse rejetée : ' + String(r && r.message ? r.message : r), pile: r && r.stack ? String(r.stack).slice(0, 1500) : '' });
    });
    ['error', 'warn'].forEach(function (niveau) {
      var orig = console[niveau];
      if (typeof orig !== 'function') return;
      console[niveau] = function () {
        try {
          if (nbErreurs++ <= 30) {
            var msg = Array.prototype.map.call(arguments, function (a) { try { return typeof a === 'string' ? a : JSON.stringify(a); } catch (x) { return String(a); } }).join(' ');
            noter('console', { niveau: niveau, message: msg.slice(0, 1000) });
          }
        } catch (x) {}
        return orig.apply(console, arguments);
      };
    });

    /* ---------- dataLayer (fiche vue, panier, achat, contacts, cookies) ---------- */

    function copie(o, prof) {
      if (o === null || typeof o !== 'object') return typeof o === 'function' ? undefined : o;
      if (prof > 5 || o === window || o === document) return undefined;
      if (o.nodeType) return selecteur(o);
      if (Array.isArray(o) || (typeof o.length === 'number' && !(o instanceof String))) return Array.prototype.slice.call(o, 0, 50).map(function (x) { return copie(x, prof + 1); });
      var r = {};
      for (var k in o) { if (Object.prototype.hasOwnProperty.call(o, k)) r[k] = copie(o[k], prof + 1); }
      return r;
    }
    function noterDL(item) {
      if (!item || typeof item !== 'object') return;
      if (typeof item.event === 'string') {
        // Mécanique interne de Tag Manager : sans intérêt pour le parcours.
        if (/^gtm\./.test(item.event) || item.event === 'attribution_ready') return;
        noter('datalayer', { evenement: item.event, valeurs: copie(item, 0) });
      } else if (typeof item.length === 'number' && typeof item[0] === 'string') {
        // gtag('js' | 'config' | 'set' | 'consent') à chaque page : du bruit.
        // On garde gtag('event', …) : conversions et événements Google Ads.
        if (item[0] !== 'event') return;
        noter('datalayer', { evenement: 'gtag.' + item[0] + (typeof item[1] === 'string' ? '.' + item[1] : ''), valeurs: copie(item, 0) });
      }
    }
    function brancherDataLayer() {
      var dl = window.dataLayer = window.dataLayer || [];
      if (dl.push && dl.push.__suivi) return;
      if (!dl.__suiviVu) {
        for (var i = 0; i < dl.length; i++) noterDL(dl[i]);
        dl.__suiviVu = true;
      }
      var avant = dl.push;
      var notre = function () {
        for (var j = 0; j < arguments.length; j++) { try { noterDL(arguments[j]); } catch (e) {} }
        return avant.apply(dl, arguments);
      };
      notre.__suivi = true;
      dl.push = notre;
    }
    brancherDataLayer();
    setInterval(brancherDataLayer, 2000); // Tag Manager remplace push en se chargeant

    /* ---------- Départ de la page ---------- */

    var quittee = false;
    function quitter(raison) {
      if (quittee) return;
      quittee = true;
      var a = document.activeElement;
      if (estChamp(a) && a.value) noter('champ', infosChamp(a, { abandon: true }));
      var m = Date.now();
      if (document.visibilityState === 'visible' && m - derniereActivite < 30000) actifMs += m - tic;
      tic = m;
      noter('page_quittee', { dureeMs: m - debutPage, actifMs: actifMs, defilementMax: defilementMax, lcpMs: lcp, raison: raison });
      envoyer(true);
    }
    window.addEventListener('pagehide', function () { quitter('pagehide'); });
    window.addEventListener('beforeunload', function () { quitter('beforeunload'); });
    window.addEventListener('pageshow', function (e) {
      if (!e.persisted) return;
      // Page revenue du cache (bouton retour) : nouvelle page vue.
      quittee = false;
      sid = sessionCourante();
      pid = nouvelId('p');
      debutPage = Date.now();
      actifMs = 0;
      pageVue('back_forward_cache');
      if (window.rrweb && window.rrweb.record && window.rrweb.record.takeFullSnapshot) {
        try { window.rrweb.record.takeFullSnapshot(true); } catch (x) {}
      }
      bientot(500);
    });

    /* ---------- Enregistrement rrweb (replay) ---------- */

    function demarrerReplay() {
      var rr = window.rrweb;
      if (!rr || !rr.record) return;
      if (coupe) return;
      try {
        arreterReplay = rr.record({
          emit: function (ev) {
            if (coupe) return;
            replay.push(ev);
            if (ev.type === 2) bientot(400); // capture complète de la page : envoyée vite
            else if (replay.length > 400) envoyer();
          },
          // rrweb ne passe par maskInputFn que pour les champs « masqués » : on
          // les masque tous, et la fonction rend la vraie valeur sauf mot de
          // passe ou carte — ou rien du tout pour la mesure d'audience.
          maskAllInputs: true,
          maskInputFn: function (texte, el) { return (restreint || estSensible(el)) ? String(texte).replace(/./g, '•') : texte; },
          blockClass: 'suivi-bloque',
          maskTextClass: 'suivi-masque',
          // Mesure d'audience : les pages du compte et de la commande affichent
          // nom, adresse, e-mail… on les enregistre sans leur texte.
          maskTextSelector: restreint && /^\/(?:[a-z]{2}\/)?(?:compte|commande|account|checkout|konto|kasse)(?:\/|$)/.test(location.pathname) ? 'body' : null,
          // Feuilles de style lues sur le site au moment du replay, pas copiées
          // dans chaque page : enregistrements bien plus légers.
          inlineStylesheet: false,
          recordCanvas: false,
          collectFonts: false,
          sampling: { mousemove: 50, mouseInteraction: true, scroll: 150, media: 800, input: 'last' },
          slimDOMOptions: { script: true, comment: true, headFavicon: true, headWhitespace: true, headMetaSocial: true, headMetaRobots: true, headMetaHttpEquiv: true, headMetaAuthorship: true, headMetaVerification: true }
        });
      } catch (e) {
        noter('erreur', { message: 'rrweb : ' + String(e && e.message) });
      }
    }
    // Une page ouverte en arrière-plan peut avoir une fenêtre de 0 px : la
    // capture serait illisible. On attend une vraie taille de fenêtre.
    function quandVisible(fn) {
      if (window.innerWidth > 0 && window.innerHeight > 0) return fn();
      var fait = false;
      var iv = null;
      var go = function () {
        if (fait || !(window.innerWidth > 0 && window.innerHeight > 0)) return;
        fait = true;
        window.removeEventListener('resize', go);
        document.removeEventListener('visibilitychange', go);
        clearInterval(iv);
        fn();
      };
      window.addEventListener('resize', go);
      document.addEventListener('visibilitychange', go);
      iv = setInterval(go, 500);
    }
    function chargerRrweb() {
      if (window.rrweb && window.rrweb.record) return demarrerReplay();
      var s = document.createElement('script');
      s.src = URL_RRWEB;
      s.async = true;
      s.onload = demarrerReplay;
      (document.head || document.documentElement).appendChild(s);
    }
    quandVisible(chargerRrweb);

    /* Accord retiré (« Gérer mes cookies ») : plus rien n'est noté ni envoyé,
       et les cookies de suivi sont effacés. */
    return function arreter() {
      coupe = true;
      file = [];
      replay = [];
      if (arreterReplay) { try { arreterReplay(); } catch (e) {} }
      ecrireCookie('alt_vid', '', 0);
      ecrireCookie('alt_sid', '', 0);
      try { localStorage.removeItem('alt_vid'); } catch (e) {}
    };
  } // fin de demarrer()

  /* ---------- Démarrage selon le niveau et l'accord ---------- */

  function accordAudience() {
    var m = document.cookie.match(/(?:^|;\s*)cpf_consent=([^;]+)/);
    try {
      var c = m ? JSON.parse(decodeURIComponent(m[1])) : null;
      return !!(c && c.version === 1 && c.analytics === true);
    } catch (e) { return false; }
  }

  var niveauServeur = (balise && balise.getAttribute('data-niveau')) || 'complet';
  var lance = '';
  var arreter = null;
  function lancer(n) {
    if (lance) return;
    lance = n;
    arreter = demarrer(n);
  }
  if (niveauServeur === 'complet') lancer('complet');
  else if (niveauServeur === 'accord' || accordAudience()) lancer('accord');
  // Le bandeau annonce chaque choix (et le rappelle à chaque page).
  document.addEventListener('cpf:consent', function (e) {
    var oui = !!(e && e.detail && e.detail.analytics);
    if (oui && !lance) lancer('accord');
    else if (!oui && lance === 'accord' && arreter) { arreter(); arreter = null; }
  });
})();
