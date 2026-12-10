// ===================================================================
//  Espace restaurant — l'ecran du comptoir.
//
//  Une commande arrive, on l'accepte ou on la refuse, on dit quand
//  c'est pret. Rien d'autre : c'est un ecran qu'on regarde les mains
//  pleines, entre deux services.
//
//  Le code d'acces n'est jamais verifie ici : il part a la fonction
//  `restaurant-ksm`, qui seule detient la cle capable de lire les
//  commandes. Un code faux ne renvoie rien du tout.
// ===================================================================
(function () {
  'use strict';

  var config = window.LOCWEB_CONFIG;
  var CLE = 'locweb_resto_code_' + config.clientId;
  var URL_FN = config.supabaseUrl + '/functions/v1/restaurant-ksm';

  var code = localStorage.getItem(CLE) || '';
  var connues = Object.create(null);   // commandes deja vues, pour reperer les nouvelles
  var premierTour = true;
  var sonActif = false;
  var minuteur = null;

  var $ = function (s) { return document.querySelector(s); };

  var LIBELLE = {
    recue: 'À accepter',
    acceptee: 'En préparation',
    prete: 'Prête',
    recuperee: 'Récupérée'
  };

  function euros(n) { return Number(n).toFixed(2).replace('.', ',') + ' €'; }

  function appel(action, params) {
    var corps = { token: code, client_id: config.clientId, action: action };
    for (var k in params) corps[k] = params[k];

    return fetch(URL_FN, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        apikey: config.supabaseAnonKey,
        Authorization: 'Bearer ' + config.supabaseAnonKey
      },
      body: JSON.stringify(corps)
    }).then(function (r) {
      return r.json().then(function (d) {
        if (!r.ok) throw new Error(d && d.error ? d.error : 'Erreur ' + r.status);
        return d;
      });
    });
  }

  // -----------------------------------------------------------------
  //  Entrer
  // -----------------------------------------------------------------
  function valider() {
    var saisi = $('#code-input').value.trim();
    if (!saisi) return;
    code = saisi;
    $('#code-erreur').textContent = '';

    appel('lister_commandes')
      .then(function () {
        localStorage.setItem(CLE, code);
        ouvrir();
      })
      .catch(function () {
        code = '';
        // On precise la casse : c'est la cause la plus frequente d'un
        // refus, et « Code incorrect » tout seul laisse chercher.
        $('#code-erreur').textContent = 'Code incorrect. Attention aux majuscules.';
      });
  }

  function ouvrir() {
    $('#ecran-code').style.display = 'none';
    $('#ecran-app').style.display = 'block';
    document.querySelectorAll('[data-rubrique]').forEach(function (b) {
      b.addEventListener('click', function () { rubrique(b.getAttribute('data-rubrique')); });
    });

    // Empeche le telephone du comptoir de s'eteindre pendant le
    // service. Non supporte partout, et c'est sans consequence : on
    // ne previent pas, l'ecran se rallume au toucher comme avant.
    if (navigator.wakeLock) {
      navigator.wakeLock.request('screen').catch(function () {});
    }

    etatPush();
    chargerHoraires();
    rafraichir();
    relancer();

    // Mise a jour toute seule (2026-10-17) : quand LocWeb publie une nouvelle
    // version de l'ecran, il se recharge — jamais pendant qu'une commande
    // attend d'etre acceptee, ni pendant une saisie. Les commandes vivent
    // sur le serveur : un rechargement n'en fait perdre aucune.
    setInterval(verifierVersion, 5 * 60000);

    // Onglet remis au premier plan : on ne fait pas attendre dix
    // secondes de plus quelqu'un qui vient regarder son ecran.
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) rafraichir();
    });

    // Un doigt sur l'ecran veut dire « montre-moi maintenant ».
    document.addEventListener('click', function () {
      if (cadence() !== SERVICE) rafraichir();
    });
  }

  // -----------------------------------------------------------------
  //  Le son d'une nouvelle commande
  // -----------------------------------------------------------------
  /* Un ecran de cuisine qui ne signale rien est un ecran que personne
     ne regarde. Le son est synthetise : pas de fichier a charger, et
     rien a maintenir. Il reste coupe par defaut — c'est au comptoir
     de decider, et un navigateur refuse de toute facon de jouer un
     son avant un vrai geste de l'utilisateur. */
  var audio = null;

  function sonner() {
    if (!sonActif) return;
    try {
      if (!audio) audio = new (window.AudioContext || window.webkitAudioContext)();
      var t = audio.currentTime;
      [880, 1174].forEach(function (freq, i) {
        var o = audio.createOscillator();
        var g = audio.createGain();
        o.type = 'sine';
        o.frequency.value = freq;
        g.gain.setValueAtTime(0.0001, t + i * 0.16);
        g.gain.exponentialRampToValueAtTime(0.22, t + i * 0.16 + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, t + i * 0.16 + 0.34);
        o.connect(g); g.connect(audio.destination);
        o.start(t + i * 0.16); o.stop(t + i * 0.16 + 0.36);
      });
    } catch (e) { /* pas de son : ce n'est pas une raison d'arreter l'ecran */ }
  }

  function basculerSon() {
    sonActif = !sonActif;
    var b = $('#son-btn');
    b.textContent = sonActif ? 'Son activé' : 'Son coupé';
    if (sonActif) { b.setAttribute('data-on', ''); sonner(); }
    else b.removeAttribute('data-on');
  }

  // -----------------------------------------------------------------
  //  La liste
  // -----------------------------------------------------------------
  /* ----------------------------------------------------------------
     La cadence de l'ecran.

     Chaque interrogation du serveur est facturee. Un ecran laisse
     allume jour et nuit toutes les dix secondes, c'est 260 000 appels
     par mois pour un seul comptoir — l'essentiel pendant des heures
     ou personne ne commande.

       - en service (et la demi-heure autour) : 15 s ;
       - le reste de la journee               : 2 min ;
       - la nuit (minuit a 7 h)               : rien du tout.

     Rien n'est perdu pour autant : l'ecran se remet a jour des qu'on
     le regarde (retour au premier plan) ou qu'on le touche, et la
     notification poussee previent d'une nouvelle commande meme quand
     l'ecran dort.
     ---------------------------------------------------------------- */
  var SERVICE = 15000, JOURNEE = 60000;
  var plages = null;   // [[debutMin, finMin], ...] pour aujourd'hui
  var horairesLe = 0;  // jour ou les horaires ont ete lus

  function minutesMaintenant() {
    var d = new Date();
    return d.getHours() * 60 + d.getMinutes();
  }

  function enService() {
    if (!plages) return true;   // horaires inconnus : on reste reactif
    var m = minutesMaintenant();
    return plages.some(function (p) { return m >= p[0] - 30 && m <= p[1] + 30; });
  }

  function nuit() {
    var m = minutesMaintenant();
    return m < 7 * 60 && !enService();
  }

  function cadence() {
    if (enService()) return SERVICE;
    if (nuit()) return 0;       // 0 = en pause jusqu'au matin
    return JOURNEE;
  }

  function relancer() {
    clearTimeout(minuteur);
    var c = cadence();
    if (!c) {
      // Pause de nuit : on se reveille a 7 h, sans rien demander d'ici la.
      var d = new Date(); d.setHours(7, 0, 0, 0);
      if (d <= new Date()) d.setDate(d.getDate() + 1);
      majPause(true);
      minuteur = setTimeout(function () { rafraichir(); }, d - new Date());
      return;
    }
    majPause(false);
    minuteur = setTimeout(function () { rafraichir(); }, c);
  }

  function majPause(dort) {
    var t = $('#pouls-txt');
    if (dort && t) t.textContent = 'En veille jusqu’à 7 h';
  }

  /* Les horaires viennent de la fiche du site : si Kassim les change
     depuis son espace, le comptoir suit sans qu'on y touche. Relus une
     fois par jour, ce qui ne pese rien. */
  function chargerHoraires() {
    var jour = new Date().getDate();
    if (plages && horairesLe === jour) return;

    fetch(config.supabaseUrl + '/rest/v1/contenu_site?client_id=eq.'
        + config.clientId + '&cle_bloc=like.horaires_%25&select=cle_bloc,valeur', {
      headers: { apikey: config.supabaseAnonKey, Authorization: 'Bearer ' + config.supabaseAnonKey }
    })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (lignes) {
        if (!lignes) return;
        var noms = ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi'];
        var cle = 'horaires_' + noms[new Date().getDay()];
        var l = lignes.filter(function (x) { return x.cle_bloc === cle; })[0];
        horairesLe = jour;
        plages = l ? lire(l.valeur) : null;
      })
      .catch(function () { /* hors ligne : on garde la cadence courante */ });
  }

  // « 11h45-13h30 · 18h30-22h » -> [[705, 810], [1110, 1320]]
  function lire(texte) {
    if (!texte || /ferm/i.test(texte)) return [];
    var p = [], m, re = /(\d{1,2})\s*h\s*(\d{2})?\s*[^\d]{1,3}\s*(\d{1,2})\s*h\s*(\d{2})?/g;
    while ((m = re.exec(texte))) {
      p.push([Number(m[1]) * 60 + Number(m[2] || 0), Number(m[3]) * 60 + Number(m[4] || 0)]);
    }
    return p.length ? p : null;
  }

  function rafraichir() {
    appel('lister_commandes')
      .then(function (d) {
        pouls(true);
        var l = d.commandes || [];
        afficher(l.concat(recentes().filter(function (r) { return !l.some(function (c) { return c.id === r.id; }); })));
      })
      .catch(function (err) {
        console.warn(err);
        pouls(false);
      });
  }

  function pouls(ok) {
    var el = $('#pouls');
    if (ok) {
      el.classList.remove('perdu');
      $('#pouls-txt').textContent = 'À jour';
    } else {
      el.classList.add('perdu');
      $('#pouls-txt').textContent = 'Connexion perdue';
    }
    // Apres l'affichage : la mise en veille doit pouvoir ecraser
    // « A jour » dans le bandeau, pas l'inverse.
    chargerHoraires();
    relancer();
  }

  function afficher(commandes) {
    var zone = $('#cmds');
    var n = { recue: 0, acceptee: 0, prete: 0 };
    var nouvelle = false;

    commandes.forEach(function (c) {
      if (n[c.statut] !== undefined) n[c.statut]++;
      if (!connues[c.id]) {
        connues[c.id] = true;
        // Au tout premier chargement, tout est « nouveau » : sonner
        // ferait retentir dix bips d'un coup a l'ouverture de l'ecran.
        if (!premierTour && c.statut === 'recue') nouvelle = true;
      }
    });
    premierTour = false;
    if (nouvelle) sonner();

    $('#c-attente').querySelector('b').textContent = n.recue;
    if (n.recue) $('#c-attente').setAttribute('data-alerte', '');
    else $('#c-attente').removeAttribute('data-alerte');
    $('#n-prep').textContent = n.acceptee;
    $('#n-prete').textContent = n.prete;

    if (!commandes.length) {
      zone.innerHTML = '<div class="vide"><b>Aucune commande en cours</b>'
        + 'Les nouvelles commandes apparaissent ici toutes seules.</div>';
      return;
    }

    /* Les commandes a accepter passent devant, puis celles qui sont
       pretes (quelqu'un attend au comptoir), puis celles en cours.
       L'ordre d'arrivee departage a l'interieur de chaque groupe. */
    var rang = { recue: 0, prete: 1, acceptee: 2, recuperee: 3 };
    commandes.sort(function (a, b) {
      var d = (rang[a.statut] ?? 9) - (rang[b.statut] ?? 9);
      return d !== 0 ? d : new Date(a.date_creation) - new Date(b.date_creation);
    });

    zone.innerHTML = '';
    commandes.forEach(function (c) { zone.appendChild(carte(c)); });
  }

  function el(balise, classe, contenu) {
    var e = document.createElement(balise);
    if (classe) e.className = classe;
    if (contenu != null) e.textContent = contenu;
    return e;
  }

  function carte(c) {
    var d = el('div', 'cmd');
    d.setAttribute('data-statut', c.statut);

    // --- entete
    var tete = el('div', 'cmd-tete');
    tete.appendChild(el('span', 'cmd-ref', String(c.id).slice(0, 8).toUpperCase()));
    tete.appendChild(el('span', 'cmd-nom', c.nom_client || 'Sans nom'));
    tete.appendChild(el('span', 'cmd-total', euros(c.total)));
    d.appendChild(tete);

    // --- ligne d'informations
    var meta = el('div', 'cmd-meta');
    var etat = el('span', 'etat', LIBELLE[c.statut] || c.statut);
    etat.setAttribute('data-s', c.statut);
    meta.appendChild(etat);

    var heure = c.heure_confirmee || c.heure_demandee;
    if (heure) {
      var h = el('span');
      h.appendChild(document.createTextNode(c.heure_confirmee ? 'Retrait ' : 'Demandé pour '));
      h.appendChild(el('b', null, heure));
      meta.appendChild(h);
    }

    if (c.telephone_client) {
      var tel = el('span');
      var a = el('a', null, c.telephone_client);
      a.href = 'tel:' + String(c.telephone_client).replace(/[^0-9+]/g, '');
      tel.appendChild(a);
      meta.appendChild(tel);
    }
    meta.appendChild(el('span', null, 'Reçue à ' + heureDe(c.date_creation)));
    d.appendChild(meta);

    // --- le message du client, AVANT les plats (2026-09-16) : il se lit
    // avant de preparer, pas une fois le sac ferme.
    if (c.commentaire) {
      var msg = el('p', 'cmd-message');
      msg.appendChild(el('b', null, 'Message : '));
      msg.appendChild(document.createTextNode(c.commentaire));
      d.appendChild(msg);
    }

    d.appendChild(listePlats(c.articles || []));

    // --- ce qu'on peut faire
    if (c.statut === 'recue') d.appendChild(zoneAcceptation(c));
    else d.appendChild(actions(c));

    return d;
  }

  /* Les plats, regroupes (2026-09-16).

     Un supplement ou une formule menu est une LIGNE A PART de la
     commande (c'est ce qui le rend payant), avec le nom du plat en
     premiere option : « Cheddar (Le Fleurie) ». Affichees telles
     quelles, un seul menu burger prenait quatre lignes. On les range
     donc sous leur plat :

       ×1 Le Fleurie
          sans miel, sans salade fraiche
          + Steak supplementaire · + Cheddar
          Menu : Orangina 33 cl */
  function regrouper(articles) {
    /* Bug du 2026-10-17 : deux maxi tacos differents, et tous les
       supplements « (Maxi tacos) » allaient sous le PREMIER. Le site
       envoie maintenant un repere « num 1 », « num 2 » quand un meme plat
       est commande en plusieurs versions : chaque supplement retrouve
       SON plat. Le repere ne s'affiche pas, la separation si. */
    var lignes = articles.map(function (a) {
      // Les options sont accolees au nom par le serveur, entre parentheses.
      var m = String(a.nom).match(/^(.*?)\s*\((.+)\)$/);
      var options = m ? m[2].split(', ') : [];
      var num = null;
      options = options.filter(function (o) {
        var r = /^num (\d+)$/.exec(o);
        if (r) { num = r[1]; return false; }
        return true;
      });
      return { a: a, nom: m ? m[1] : String(a.nom), options: options, num: num, ajouts: [], rattachee: false };
    });

    lignes.forEach(function (l) {
      if (!l.options.length) return;
      var plat = null;
      for (var i = 0; i < lignes.length; i++) {
        var p = lignes[i];
        if (p !== l && !p.rattachee && p.nom === l.options[0] && p.num === l.num) { plat = p; break; }
      }
      if (!plat) return;
      plat.ajouts.push(l);
      l.rattachee = true;
    });
    return lignes;
  }

  function listePlats(articles) {
    var lignes = regrouper(articles);
    var arts = el('div', 'cmd-articles');
    lignes.forEach(function (l) {
      if (l.rattachee) return;
      var ligne = el('div', 'art');
      ligne.appendChild(el('span', 'art-q', '×' + l.a.quantite));

      var nom = el('div', 'art-n');
      var titre = el('span', 'art-titre', l.nom);
      if (l.num) titre.appendChild(el('span', 'art-num', 'n°' + l.num));
      nom.appendChild(titre);
      // « sans oignons » doit se voir, pas se lire.
      if (l.options.length) nom.appendChild(el('span', 'art-opt', l.options.join(' · ')));

      l.ajouts.forEach(function (s) {
        var qte = s.a.quantite !== l.a.quantite ? s.a.quantite + '× ' : '';
        var precision = s.options.slice(1).join(', ');
        if (/^formule menu$/i.test(s.nom)) {
          nom.appendChild(el('span', 'art-menu', qte + 'Menu' + (precision ? ' : ' + precision : '')));
        } else {
          nom.appendChild(el('span', 'art-sup', '+ ' + qte + s.nom + (precision ? ' (' + precision + ')' : '')));
        }
      });

      ligne.appendChild(nom);
      arts.appendChild(ligne);
    });
    return arts;
  }

  var VERSION_ECRAN = '13';
  function verifierVersion() {
    fetch('version-comptoir.json?t=' + Date.now(), { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (j) {
        if (!j || !j.v || String(j.v) === VERSION_ECRAN) return;
        var attend = document.querySelector('.cmd[data-statut="recue"]');
        var saisie = document.activeElement && /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName);
        if (!attend && !saisie) location.reload();
      })
      .catch(function () {});
  }

  /* ---------------- le ticket cuisine (2026-12-10) ----------------

     Imprimante de Kassim : Epson TM-P20II (58 mm) reliee a l'iPad en
     Bluetooth. Une page web ne parle pas Bluetooth sur iPad : on passe
     par l'appli gratuite Epson « TM Print Assistant », qui recoit le
     ticket en ePOS-Print XML par son adresse tmprintassistant:// et
     l'envoie a l'imprimante choisie dans l'appli. Un appui par ticket,
     depuis un clic (iOS refuse d'ouvrir une appli sans geste).

     58 mm = 32 caracteres par ligne. Sans accents ni symboles : le jeu
     de caracteres de l'imprimante n'est pas garanti, un « e » vaut
     mieux qu'un « ? » sur un ticket de cuisine. */
  var LARGEUR = 32;
  function brut(s) {
    return String(s == null ? '' : s).replace(/œ/g, 'oe').replace(/Œ/g, 'OE').replace(/æ/g, 'ae')
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .replace(/€/g, 'EUR').replace(/[’‘]/g, "'").replace(/[«»“”]/g, '"').replace(/[–—]/g, '-')
      .replace(/×/g, 'x').replace(/·/g, '-').replace(/[^\x20-\x7E\n]/g, '');
  }
  function xml(s) { return brut(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
  function ligneTxt(s) { return '<text>' + xml(s) + '&#10;</text>'; }
  function style(o) {
    return '<text' + Object.keys(o).map(function (k) { return ' ' + k + '="' + o[k] + '"'; }).join('') + '/>';
  }
  var TRAIT = new Array(LARGEUR + 1).join('-');

  function ticketXml(c) {
    var x = [];
    var heure = c.heure_confirmee || c.heure_demandee || '';
    x.push(style({ align: 'center' }));
    x.push(style({ dw: 'true', dh: 'true', em: 'true' }), ligneTxt(c.nom_client || 'Sans nom'));
    x.push(style({ dw: 'false', dh: 'true', em: 'true' }), ligneTxt(heure ? 'Retrait ' + heure : 'Heure non precisee'));
    x.push(style({ dw: 'false', dh: 'false', em: 'false' }), ligneTxt('Ref ' + String(c.id).slice(0, 8).toUpperCase() + ' - recue ' + heureDe(c.date_creation)));
    x.push(style({ align: 'left' }), ligneTxt(TRAIT));
    if (c.commentaire) {
      x.push(style({ em: 'true' }), ligneTxt('MESSAGE : ' + c.commentaire), style({ em: 'false' }), ligneTxt(TRAIT));
    }
    regrouper(c.articles || []).forEach(function (l) {
      if (l.rattachee) return;
      x.push(style({ dh: 'true', em: 'true' }), ligneTxt(l.a.quantite + 'x ' + l.nom + (l.num ? ' (n' + l.num + ')' : '')), style({ dh: 'false', em: 'false' }));
      if (l.options.length) x.push(ligneTxt('   ' + l.options.join(', ')));
      l.ajouts.forEach(function (s) {
        var qte = s.a.quantite !== l.a.quantite ? s.a.quantite + 'x ' : '';
        var precision = s.options.slice(1).join(', ');
        if (/^formule menu$/i.test(s.nom)) x.push(ligneTxt('   Menu ' + qte + (precision ? ': ' + precision : '')));
        else x.push(ligneTxt('   + ' + qte + s.nom + (precision ? ' (' + precision + ')' : '')));
      });
      x.push('<feed line="1"/>');
    });
    x.push(ligneTxt(TRAIT));
    x.push(style({ align: 'right', em: 'true' }), ligneTxt('Total ' + Number(c.total || 0).toFixed(2).replace('.', ',') + ' EUR'), style({ em: 'false' }));
    x.push(style({ align: 'left' }));
    if (c.telephone_client) x.push(ligneTxt('Tel ' + c.telephone_client));
    x.push('<feed line="4"/>');
    return '<epos-print xmlns="http://www.epson-pos.com/schemas/2011/03/epos-print">' + x.join('') + '</epos-print>';
  }

  function envoyerTicket(contenu) {
    location.href = 'tmprintassistant://tmprintassistant.epson.com/print?ver=1&data-type=eposprintxml&error-dialog=yes&data='
      + encodeURIComponent(contenu);
  }
  /* Un bouton « Imprimer » sur chaque commande, rien d'automatique
     (Kassim, 2026-12-10). */
  function boutonImprimer(c) {
    var b = el('button', 'b', 'Imprimer');
    b.type = 'button';
    b.addEventListener('click', function () { envoyerTicket(ticketXml(c)); });
    return b;
  }

  /* ---------------- les rubriques ---------------- */
  function rubrique(nom) {
    document.querySelectorAll('[data-rubrique]').forEach(function (b) {
      var on = b.getAttribute('data-rubrique') === nom;
      b.classList.toggle('on', on); b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    document.querySelectorAll('[data-vue]').forEach(function (v) { v.hidden = v.getAttribute('data-vue') !== nom; });
    if (nom === 'epuises') chargerProduits();
    if (nom === 'fermetures') chargerFermetures();
  }

  // Plats epuises : un plat touche disparait du site (« epuise ») ; touche a nouveau, il revient.
  function chargerProduits() {
    var z = $('#epuises');
    z.innerHTML = '<p class="vue-aide">Chargement de la carte…</p>';
    appel('lister_produits').then(function (d) {
      var cats = {}, ordre = [];
      (d.produits || []).forEach(function (p) {
        var c = (p.categorie || 'Autres').trim();
        if (!cats[c]) { cats[c] = []; ordre.push(c); }
        cats[c].push(p);
      });
      z.innerHTML = '';
      var nb = (d.produits || []).filter(function (p) { return p.disponible === false; }).length;
      z.appendChild(el('p', 'vue-aide', nb ? nb + ' plat' + (nb > 1 ? 's' : '') + ' épuisé' + (nb > 1 ? 's' : '') + ' en ce moment. Touchez un plat pour le remettre.'
        : 'Touchez un plat épuisé : il passe « épuisé » sur le site tout de suite. Touchez-le à nouveau quand il revient.'));
      ordre.forEach(function (c) {
        z.appendChild(el('h3', 'vue-titre', c));
        var g = el('div', 'plats-grille');
        cats[c].forEach(function (p) {
          var b = el('button', 'plat-btn');
          b.type = 'button';
          if (p.disponible === false) b.setAttribute('data-epuise', '');
          b.appendChild(el('span', 'plat-nom', p.nom));
          b.appendChild(el('span', 'plat-etat', p.disponible === false ? 'Épuisé' : 'Disponible'));
          b.addEventListener('click', function () {
            var dispo = p.disponible === false;
            b.disabled = true;
            appel('maj_disponible', { produit_id: p.id, disponible: dispo })
              .then(function () { p.disponible = dispo; chargerProduits(); })
              .catch(function (e) { b.disabled = false; alert('Erreur : ' + e.message); });
          });
          g.appendChild(b);
        });
        z.appendChild(g);
      });
    }).catch(function (e) { z.innerHTML = '<p class="vue-aide">Carte indisponible : ' + e.message + '</p>'; });
  }

  // Fermetures exceptionnelles : le site ne prend aucune commande pendant ce temps.
  var fermetures = [];
  function chargerFermetures() {
    appel('lire_fermetures').then(function (d) { fermetures = d.fermetures || []; afficherFermetures(); })
      .catch(function (e) { $('#fermetures-liste').innerHTML = '<p class="vue-aide">Erreur : ' + e.message + '</p>'; });
  }
  function dateFr(iso) {
    return new Date(iso).toLocaleString('fr-FR', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  }
  function afficherFermetures() {
    var z = $('#fermetures-liste');
    z.innerHTML = '';
    var l = fermetures.filter(function (f) { return Date.parse(f.au) > Date.now(); });
    if (!l.length) { z.appendChild(el('p', 'vue-aide', 'Aucune fermeture prévue.')); return; }
    l.forEach(function (f) {
      var r = el('div', 'ferm-ligne');
      var t = el('div', 'ferm-texte');
      t.appendChild(el('b', null, 'Du ' + dateFr(f.du) + ' au ' + dateFr(f.au)));
      if (f.motif) t.appendChild(el('span', null, f.motif));
      if (Date.now() >= Date.parse(f.du)) t.appendChild(el('span', 'ferm-encours', 'En cours : le site ne prend pas de commande'));
      r.appendChild(t);
      var x = el('button', 'b b-refus', 'Supprimer');
      x.type = 'button';
      x.addEventListener('click', function () {
        if (!confirm('Supprimer cette fermeture ?')) return;
        enregistrerFermetures(fermetures.filter(function (y) { return y !== f; }));
      });
      r.appendChild(x);
      z.appendChild(r);
    });
  }
  function enregistrerFermetures(l) {
    appel('maj_fermetures', { fermetures: l })
      .then(function (d) { fermetures = d.fermetures || l; afficherFermetures(); })
      .catch(function (e) { alert('Erreur : ' + e.message); });
  }
  document.addEventListener('submit', function (e) {
    if (!e.target.matches('#ferm-form')) return;
    e.preventDefault();
    var du = $('#ferm-du').value, au = $('#ferm-au').value;
    if (!du || !au || du >= au) { alert('Indiquez une date de début et une date de fin.'); return; }
    enregistrerFermetures(fermetures.concat([{ du: new Date(du).toISOString(), au: new Date(au).toISOString(), motif: $('#ferm-motif').value.trim() }]));
    e.target.reset();
  });

  function heureDe(iso) {
    var t = new Date(iso);
    return String(t.getHours()).padStart(2, '0') + 'h' + String(t.getMinutes()).padStart(2, '0');
  }

  /* Accepter, c'est s'engager sur une heure. On propose donc celle que
     le client a demandee, deja selectionnee, entouree de creneaux
     proches : en coup de feu, « je ne peux pas a 19h30 mais a 19h45
     oui » doit se dire en un geste, sans clavier. */
  function zoneAcceptation(c) {
    var bloc = document.createElement('div');

    var h = el('div', 'heures');
    h.appendChild(el('p', null, 'À quelle heure sera-t-elle prête ?'));
    var liste = el('div', 'heures-liste');

    var choix = creneaux(c.heure_demandee);
    var choisie = choix.defaut;

    choix.liste.forEach(function (lib) {
      var b = el('button', 'h-btn', lib);
      b.type = 'button';
      if (lib === choix.defaut) b.setAttribute('data-choisi', '');
      if (lib === choix.demandee) b.setAttribute('data-demande', '');
      b.addEventListener('click', function () {
        liste.querySelectorAll('.h-btn').forEach(function (x) { x.removeAttribute('data-choisi'); });
        b.setAttribute('data-choisi', '');
        choisie = lib;
      });
      liste.appendChild(b);
    });
    h.appendChild(liste);
    bloc.appendChild(h);

    var act = el('div', 'cmd-actions');
    var ok = el('button', 'b b-ok', 'Accepter');
    ok.type = 'button';
    ok.addEventListener('click', function () {
      ok.disabled = true;
      ok.textContent = 'Envoi…';
      appel('accepter', { commande_id: c.id, heure: choisie })
        .then(rafraichir)
        .catch(function (e) {
          ok.disabled = false;
          ok.textContent = 'Accepter';
          alert('Erreur : ' + e.message);
        });
    });
    act.appendChild(ok);

    var non = el('button', 'b b-refus', 'Refuser');
    non.type = 'button';
    non.addEventListener('click', function () {
      // Un refus se voit du cote du client : on demande confirmation
      // plutot que de laisser un doigt maladroit annuler un repas.
      if (!confirm('Refuser la commande de ' + (c.nom_client || 'ce client') + ' ?')) return;
      majStatut(c.id, 'refusee', non);
    });
    act.appendChild(non);
    act.appendChild(boutonImprimer(c));

    bloc.appendChild(act);
    return bloc;
  }

  function actions(c) {
    var act = el('div', 'cmd-actions');

    if (c.statut === 'acceptee' || c.statut === 'prete') act.appendChild(boutonImprimer(c));

    if (c.statut === 'acceptee') {
      var pret = el('button', 'b b-ok', 'C’est prêt');
      pret.type = 'button';
      pret.addEventListener('click', function () { majStatut(c.id, 'prete', pret); });
      act.appendChild(pret);
    }

    if (c.statut === 'prete') {
      var pris = el('button', 'b b-or', 'Récupérée');
      pris.type = 'button';
      pris.addEventListener('click', function () { majStatut(c.id, 'recuperee', pris, c); });
      act.appendChild(pris);
    }

    if (c.statut === 'recuperee') {
      var reste = Math.max(1, Math.ceil((GARDE - (Date.now() - ((recuperees[c.id] || {}).t || Date.now()))) / 60000));
      act.appendChild(el('span', 'cmd-part', 'Récupérée · disparaît dans ' + reste + ' min'));
      var annul = el('button', 'b b-refus', 'Pas encore récupérée');
      annul.type = 'button';
      annul.addEventListener('click', function () { majStatut(c.id, 'prete', annul); });
      act.appendChild(annul);
    }

    return act;
  }

  /* Une commande recuperee reste 5 minutes a l'ecran (grisee, avec « Pas
     encore recuperee » en cas d'erreur), puis disparait toute seule. */
  var GARDE = 5 * 60000;
  var recuperees = (function () { try { return JSON.parse(localStorage.getItem('ksm_recuperees') || '{}'); } catch (e) { return {}; } })();
  function garderRecuperees() { try { localStorage.setItem('ksm_recuperees', JSON.stringify(recuperees)); } catch (e) {} }
  function recentes() {
    var l = [], t = Date.now();
    Object.keys(recuperees).forEach(function (id) {
      if (t - recuperees[id].t > GARDE) { delete recuperees[id]; return; }
      l.push(Object.assign({}, recuperees[id].c, { statut: 'recuperee' }));
    });
    garderRecuperees();
    return l;
  }

  function majStatut(id, statut, bouton, c) {
    if (bouton) { bouton.disabled = true; bouton.textContent = 'Envoi…'; }
    appel('maj_statut', { commande_id: id, statut: statut })
      .then(function () {
        if (statut === 'recuperee' && c) recuperees[id] = { c: c, t: Date.now() };
        else delete recuperees[id];
        garderRecuperees();
      })
      .then(rafraichir)
      .catch(function (e) {
        if (bouton) bouton.disabled = false;
        alert('Erreur : ' + e.message);
        rafraichir();
      });
  }

  /* Les creneaux proposes a l'acceptation : l'heure demandee au
     milieu, deux quarts d'heure avant et apres. « Dès que possible »
     n'est pas une heure — on part alors de maintenant + 20 minutes,
     le temps de preparation annonce au client. */
  function creneaux(demandee) {
    var base = null;
    var m = String(demandee || '').match(/(\d{1,2})\s*h\s*(\d{0,2})/i);
    if (m) {
      base = new Date();
      base.setHours(Number(m[1]), Number(m[2] || 0), 0, 0);
    }
    var libDemandee = base ? fmt(base) : null;

    if (!base) {
      base = new Date();
      base.setMinutes(base.getMinutes() + 20);
      base.setMinutes(Math.ceil(base.getMinutes() / 15) * 15, 0, 0);
    }

    var liste = [];
    for (var i = -2; i <= 3; i++) {
      var t = new Date(base.getTime() + i * 15 * 60000);
      liste.push(fmt(t));
    }
    return { liste: liste, defaut: fmt(base), demandee: libDemandee };
  }

  function fmt(d) {
    return String(d.getHours()).padStart(2, '0') + 'h' + String(d.getMinutes()).padStart(2, '0');
  }

  // -----------------------------------------------------------------
  //  Les notifications de commande
  //
  //  Le vrai trou que ca bouche : sans elles, cet ecran doit rester
  //  ouvert ET regarde. Tablette en veille, autre onglet, navigateur
  //  ferme, et la commande arrive sans que personne le sache.
  //
  //  On ne demande JAMAIS l'autorisation au chargement. Un navigateur
  //  qui voit surgir « Autoriser les notifications ? » sans raison se
  //  fait refuser une fois pour toutes, et il n'existe aucun moyen de
  //  redemander ensuite — c'est definitif, par appareil. La demande
  //  part donc au clic, et uniquement au clic.
  // -----------------------------------------------------------------
  /* Cle publique VAPID. Elle n'est pas secrete : elle voyage dans
     chaque abonnement et identifie l'expediteur aupres du service de
     push du navigateur. La cle privee ne quitte jamais le serveur. */
  var VAPID = 'BOcZdqb1smdsNqnHjCZHxOff-NQGry6n_m7Dos_tT1g43gn0RzcF5Zk5a6tUT7X_Cl0GodBMy4cZZcg5A6tgYvk';

  function pushPossible() {
    return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  }

  function versOctets(b64) {
    var bourrage = '='.repeat((4 - (b64.length % 4)) % 4);
    var brut = atob((b64 + bourrage).replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(brut, function (c) { return c.charCodeAt(0); });
  }

  /* Un iPad n'expose PushManager que dans une page lancee depuis
     l'ecran d'accueil. Dans un onglet Safari le bouton disparaissait
     donc sans un mot, et personne ne pouvait deviner pourquoi son
     collegue l'avait et pas lui. On explique a la place. */
  function surIOS() {
    return /iPad|iPhone|iPod/.test(navigator.userAgent) ||
           (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  }
  function installee() {
    return window.navigator.standalone === true ||
           (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches);
  }
  function note(html) {
    var n = $('#note-push');
    if (!n) return;
    n.innerHTML = html || '';
    n.hidden = !html;
  }

  function majBoutonPush(etat) {
    var b = $('#push-btn');
    if (!b) return;
    var t = $('#test-btn');
    if (t) t.hidden = (etat === 'absent' || etat === 'refuse');
    if (etat === 'absent') {
      b.hidden = true;
      note(surIOS() && !installee()
        ? 'Pour recevoir les alertes sur cet appareil, ajoutez cet \u00e9cran \u00e0 ' +
          'votre \u00e9cran d\'accueil : bouton <b>Partager</b> en haut, puis ' +
          '<b>Sur l\'\u00e9cran d\'accueil</b>. Ouvrez-le ensuite depuis l\'ic\u00f4ne ' +
          'KSM, et le bouton \u00ab Activer les alertes \u00bb appara\u00eetra.'
        : 'Les alertes ne sont pas disponibles sur ce navigateur. Le son ' +
          'des nouvelles commandes fonctionne, lui, tant que cet \u00e9cran reste ouvert.');
      return;
    }
    note(etat === 'refuse'
      ? 'Les notifications ont \u00e9t\u00e9 refus\u00e9es sur cet appareil. Il faut les ' +
        'r\u00e9autoriser dans les r\u00e9glages du navigateur pour ce site.'
      : '');
    b.hidden = false;
    b.textContent = ({
      actif: 'Alertes activées',
      refuse: 'Alertes bloquées',
      inactif: 'Activer les alertes',
      attente: 'Activation…'
    })[etat] || 'Activer les alertes';
    if (etat === 'actif') b.setAttribute('data-on', ''); else b.removeAttribute('data-on');
    b.disabled = (etat === 'attente' || etat === 'refuse');
    b.title = etat === 'refuse'
      ? 'Vous avez refusé les notifications sur cet appareil. Il faut les réautoriser dans les réglages du navigateur.'
      : '';
  }

  function etatPush() {
    if (!pushPossible()) return majBoutonPush('absent');
    if (Notification.permission === 'denied') return majBoutonPush('refuse');

    // Sans argument : la portee est deduite de la page en cours.
    // Ecrire '/Ksm/' marchait en ligne et echouait partout ailleurs.
    navigator.serviceWorker.getRegistration()
      .then(function (r) { return r ? r.pushManager.getSubscription() : null; })
      .then(function (ab) {
        majBoutonPush(ab ? 'actif' : 'inactif');
        /* L'ecran disait « Alertes activees » des que l'APPAREIL avait
           un abonnement, meme si le serveur ne l'avait plus : personne
           ne pouvait voir que plus rien n'etait envoye. On renvoie donc
           l'abonnement a chaque ouverture — c'est sans effet s'il est
           deja connu, et ca repare tout seul s'il avait disparu. */
        if (ab) appel('abonner_push', { abonnement: ab.toJSON() }).catch(function (e) {
          console.warn('Reenregistrement des alertes impossible', e);
        });
      })
      .catch(function () { majBoutonPush('inactif'); });
  }

  function activerPush() {
    if (!pushPossible()) return;
    majBoutonPush('attente');

    var reg = null;

    navigator.serviceWorker.register('sw-resto.js')
      .then(function (r) { return navigator.serviceWorker.ready.then(function () { return r; }); })
      .then(function (r) {
        reg = r;
        return Notification.requestPermission().then(function (perm) {
          if (perm !== 'granted') throw new Error('refus');
          return r.pushManager.subscribe({
            userVisibleOnly: true,   // exige par Chrome : pas de push silencieux
            applicationServerKey: versOctets(VAPID)
          });
        });
      })
      .then(function (ab) {
        /* On distingue les deux echecs possibles, parce qu'ils ne se
           reparent pas au meme endroit : l'appareil s'est abonne
           aupres d'Apple ou de Google, mais si l'enregistrement chez
           nous echoue, personne ne saura ou envoyer la notification.
           Le message le dit, au lieu d'un << reessayez >> generique. */
        return appel('abonner_push', { abonnement: ab.toJSON() })
          .catch(function (e) { throw new Error('serveur:' + (e && e.message ? e.message : '')); });
      })
      .then(function () {
        majBoutonPush('actif');
        /* `new Notification(...)` N'EXISTE PAS dans une application iOS
           ajoutee a l'ecran d'accueil : le constructeur y est absent et
           leve une erreur. Elle tombait dans le `catch` ci-dessous, qui
           affichait << les alertes n'ont pas pu etre activees >> ALORS
           QUE L'ABONNEMENT VENAIT DE REUSSIR. De quoi appuyer dix fois
           sur le bouton en croyant que rien ne marche.
           `registration.showNotification()` marche partout, iOS compris,
           et c'est deja ce qu'utilise le service worker. */
        return reg.showNotification('Alertes activées', {
          body: 'Vous serez prévenu ici à chaque nouvelle commande.',
          icon: 'icone-resto-192.png',
          badge: 'icone-resto-192.png',
          tag: 'bienvenue'
        });
      })
      .catch(function (err) {
        var m = String(err && err.message);
        console.warn('Abonnement push impossible', err);
        etatPush();
        if (m === 'refus') return;
        if (m.indexOf('serveur:') === 0) {
          alert('Cet appareil est bien inscrit, mais l’enregistrement chez '
              + 'LocWeb a échoué. Les commandes ne déclencheront pas d’alerte '
              + 'tant que ce n’est pas réglé. Prévenez LocWeb.\n\n' + m.slice(8));
        } else {
          alert('Les alertes n’ont pas pu être activées sur cet appareil. '
              + 'Réessayez, ou prévenez LocWeb.');
        }
      });
  }

  // -----------------------------------------------------------------
  //  Branchements
  // -----------------------------------------------------------------
  $('#code-valider').addEventListener('click', valider);
  $('#code-input').addEventListener('keydown', function (e) {
    if (e.key === 'Enter') valider();
  });
  $('#son-btn').addEventListener('click', basculerSon);
  /* Un bouton de test, parce qu'un comptoir qui ne recoit rien a
     besoin de savoir OU ca casse, et tout de suite.

     Il affiche une notification en local, sans passer par le serveur.
     Ce qu'il prouve, et c'est deja beaucoup :
       - la page est bien lancee depuis l'ecran d'accueil ;
       - l'autorisation est accordee ;
       - le service worker est actif et sait afficher un bandeau.
     Ce qu'il NE prouve PAS : que la notification arrive tablette en
     veille. Ca, seul un vrai push venu du serveur le dit — c'est le
     trajet suivant, et c'est la qu'il faut chercher si ce test-ci
     passe et que les commandes ne sonnent toujours pas. */
  /* LE TEST PASSE PAR LE SERVEUR (2026-09-13). L'ancien test affichait
     la notification depuis la page : il reussissait sur l'iPad de KSM
     alors que les vraies alertes n'arrivaient pas. Celui-ci demande au
     serveur d'envoyer une vraie notification a CET appareil, dix
     secondes plus tard : on verrouille l'ecran et on attend. */
  function testerAlerte() {
    var b = $('#test-btn');
    if (!pushPossible()) return;

    navigator.serviceWorker.getRegistration()
      .then(function (r) { return r ? r.pushManager.getSubscription() : null; })
      .then(function (ab) {
        if (!ab) {
          alert('Les alertes ne sont pas activ\u00e9es sur cet appareil. Appuyez d\u2019abord sur \u00ab Activer les alertes \u00bb.');
          return;
        }
        b.disabled = true;
        b.textContent = 'Envoi\u2026';
        return appel('tester_push', { abonnement: ab.toJSON(), delai: 10 }).then(function () {
          b.textContent = 'Verrouillez l\u2019\u00e9cran\u2026';
          note('Test envoy\u00e9 par le serveur. <b>Verrouillez l\u2019appareil maintenant</b> : ' +
               'une notification \u00ab Test KSM \u00bb doit arriver dans 10 secondes. ' +
               'Si rien n\u2019arrive, allez dans R\u00e9glages \u2192 Notifications \u2192 KSM et ' +
               'v\u00e9rifiez que tout est autoris\u00e9 (\u00e9cran verrouill\u00e9, banni\u00e8res, sons), ' +
               'et qu\u2019aucun mode Concentration n\u2019est actif.');
          setTimeout(function () { b.disabled = false; b.textContent = 'Tester l\u2019alerte'; }, 15000);
        });
      })
      .catch(function (e) {
        b.disabled = false;
        b.textContent = 'Tester l\u2019alerte';
        alert('Le test n\u2019a pas pu partir : ' + (e && e.message ? e.message : 'erreur inconnue'));
      });
  }

  $('#test-btn').addEventListener('click', testerAlerte);
  $('#push-btn').addEventListener('click', activerPush);

  // Code deja connu : on entre directement, mais on verifie d'abord
  // qu'il vaut encore quelque chose.
  if (code) {
    appel('lister_commandes')
      .then(ouvrir)
      .catch(function () {
        localStorage.removeItem(CLE);
        code = '';
      });
  }
})();
