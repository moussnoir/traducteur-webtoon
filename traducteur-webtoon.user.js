// ==UserScript==
// @name         Traducteur Webtoon FR
// @namespace    traducteur-webtoon-fr
// @version      4.1.0
// @description  Traduit les bulles en français et écrit le texte directement dans l'image
// @match        https://mangadna.com/*
// @match        https://www.mangadna.com/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @connect      mangadna.com
// @connect      generativelanguage.googleapis.com
// @connect      cdn.jsdelivr.net
// @require      https://raw.githubusercontent.com/moussnoir/traducteur-webtoon/main/atelier-4.0.js
// @downloadURL  https://raw.githubusercontent.com/moussnoir/traducteur-webtoon/main/traducteur-webtoon.user.js
// @updateURL    https://raw.githubusercontent.com/moussnoir/traducteur-webtoon/main/traducteur-webtoon.user.js
// @run-at       document-start
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  // ---------- Réglages ----------
  const LANGUE = 'français';
  const SELECTEUR = '.read-content img';
  // Niveau de réflexion le plus bas accepté par chaque modèle.
  const REFLEXION = { 'gemini-3.6-flash': 'minimal', 'gemini-3.5-flash-lite': 'minimal', 'gemini-3.1-flash-lite': 'minimal', 'gemini-3.8-flash': 'low' };
  // Offre gratuite : [demandes par minute, par jour]. Valeurs relevées fin 2026, corrigées si Google en annonce d'autres.
  const LIMITES = { 'gemini-3.5-flash-lite': [14, 500], 'gemini-3.1-flash-lite': [14, 500], 'gemini-3.6-flash': [4, 20], 'gemini-3.8-flash': [4, 20] };
  // Lite est rapide et a un gros quota ; Flash traduit mieux mais n'a que 20 demandes par jour :
  // on le garde pour les chapitres préparés d'avance, traduits d'un seul bloc.
  const MODELES = {
    lire: ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3.6-flash'],
    vite: ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3.6-flash', 'gemini-3.8-flash'],
    soigne: ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'],
  };
  const DELAI = { lire: 30000, vite: 40000, soigne: 120000 }, DELAI_IMAGE = 25000;
  const CHAPITRES_AVANCE = 3; // chapitres préparés pendant la lecture
  const RESERVE = 80;         // demandes Lite gardées pour la lecture en direct
  const CHAPITRES_STOCKES = 60; // chapitres dont les images finies restent sur le téléphone
  const HAUTEUR_LOT = 3500;   // hauteur d'images analysée d'un coup
  const LARGEUR_MAX = 1000;
  const EN_PARALLELE = 4;     // demandes à Gemini en même temps
  const REPLIQUES_LOT = 40;   // répliques par demande de traduction
  const CHAPITRES_EN_MEMOIRE = 150;

  const estSerie = /^\/manga\/[^/]+\/?$/.test(location.pathname) && location.pathname !== '/manga/page';
  const estChapitre = /^\/manga\/[^/]+\/[^/]+/.test(location.pathname) && !/^\/manga\/page\//.test(location.pathname);

  // Le site a des pubs qui piègent chaque appui. On passe avant elles : tout ce qui touche
  // notre bouton est intercepté ici et n'atteint jamais la page (la clé tapée non plus).
  const hote = document.createElement('div');
  const ombre = hote.attachShadow({ mode: 'closed' });
  let action = () => {};
  ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'touchstart', 'touchend', 'click', 'auxclick',
    'keydown', 'keyup', 'keypress', 'beforeinput', 'input', 'paste', 'focusin', 'focusout'].forEach(type => {
    window.addEventListener(type, e => {
      if (e.target !== hote) return;
      e.stopImmediatePropagation();
      if (type === 'click') action(ombre.elementFromPoint(e.clientX, e.clientY));
    }, { capture: true, passive: true });
  });

  const pause = ms => new Promise(r => setTimeout(r, ms));

  // ---------- Réseau ----------
  function requete(opts) {
    return new Promise((ok, ko) => GM_xmlhttpRequest({
      timeout: 90000, ...opts,
      onload: ok,
      onerror: () => ko(new Error('Connexion impossible')),
      ontimeout: () => ko(new Error('Délai dépassé')),
    }));
  }

  const urlImage = img => {
    const lazy = img.getAttribute('data-src') || img.getAttribute('data-lazy-src') || img.getAttribute('data-original');
    return new URL((lazy || img.getAttribute('src') || '').trim(), location.href).href;
  };

  // Le serveur d'images répond « erreur 500 » si on va trop vite : 3 à la fois, et on réessaie.
  let imagesEnCours = 0; const fileImages = [];
  async function chargerBlob(url) {
    if (imagesEnCours >= 3) await new Promise(ok => fileImages.push(ok));
    imagesEnCours++;
    try {
      let statut = 0;
      for (let essai = 0; essai < 5; essai++) {
        if (essai) await pause(400 * 2 ** essai);
        const opts = { method: 'GET', url, responseType: 'blob', timeout: DELAI_IMAGE };
        if (essai % 2 === 0) opts.headers = { Referer: location.origin + '/' };
        const rep = await requete(opts).catch(() => ({ status: 0 }));
        statut = rep.status;
        if (statut === 200 && rep.response && rep.response.size > 100) return rep.response;
      }
      throw new Error('Image du site indisponible (' + (statut || 'délai') + ')');
    } finally { imagesEnCours--; const f = fileImages.shift(); if (f) f(); }
  }

  // ---------- IA ----------
  const schema = champ => ({
    type: 'array',
    items: { type: 'object', properties: { n: { type: 'integer' }, [champ]: { type: 'string' } }, required: ['n', champ] },
  });
  const modelesMorts = new Set();

  // ---------- Quota ----------
  // Compte les demandes du jour (le compteur de Google repart à minuit, heure du Pacifique).
  const quota = (() => {
    const jourGoogle = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
    const lireQ = () => { const q = GM_getValue('quota', null), j = jourGoogle(); return q && q.jour === j ? q : { jour: j, n: {}, fini: {}, t: {}, max: (q && q.max) || {} }; };
    const max = (q, m) => q.max[m] || LIMITES[m][1];
    return {
      // 0 = libre, Infinity = épuisé aujourd'hui, sinon délai à attendre en ms
      attente(m) {
        const q = lireQ(); if (q.fini[m]) return Infinity;
        const t = (q.t[m] || []).filter(x => Date.now() - x < 60000);
        return t.length < LIMITES[m][0] ? 0 : 60000 - (Date.now() - t[0]) + 200;
      },
      compter(m) { const q = lireQ(); q.n[m] = (q.n[m] || 0) + 1; q.t[m] = (q.t[m] || []).filter(x => Date.now() - x < 60000).concat(Date.now()); GM_setValue('quota', q); },
      epuiser(m, reponse) {
        const q = lireQ(), v = /PerDay[\s\S]{0,300}?"quotaValue"\s*:\s*"(\d+)"/.exec(reponse);
        q.fini[m] = true; if (v && +v[1]) q.max[m] = +v[1]; GM_setValue('quota', q);
      },
      reste() { const q = lireQ(); return MODELES.lire.slice(0, 2).reduce((t, m) => t + (q.fini[m] || modelesMorts.has(m) ? 0 : Math.max(0, max(q, m) - (q.n[m] || 0))), 0); },
      resume() { const q = lireQ(); return Object.keys(LIMITES).map(m => `${m.replace('gemini-', '')} : ${q.n[m] || 0}/${max(q, m)}${q.fini[m] ? ' (épuisé)' : ''}`).join(' · '); },
      // heure locale à laquelle le quota repart
      retour() {
        const h = new Date().toLocaleTimeString('en-GB', { timeZone: 'America/Los_Angeles', hour12: false }).split(':').map(Number);
        return new Date(Date.now() + (86400 - (h[0] % 24) * 3600 - h[1] * 60 - h[2]) * 1000).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
      },
    };
  })();

  const consigneLire = (a, b) => `Ces planches contiennent des extraits de webtoon numérotés de ${a} à ${b} (numéro rouge au-dessus de chaque extrait).
Pour chaque numéro, recopie dans "vo" le texte exact de l'extrait, en entier, dans sa langue d'origine, sans le traduire, sur une seule ligne.
Beaucoup d'extraits sont de simples morceaux de dessin : n'invente jamais de texte. Mets "vo": "" s'il n'y a pas de texte lisible.
Réponds uniquement par un tableau JSON avec une entrée par numéro : [{"n": ${a}, "vo": "…"}].`;

  const consigneTraduire = (titre, script, lignes, deja, avant) => `Tu es le traducteur attitré d'un webtoon publié en ${LANGUE}. Série et chapitre : « ${titre} ».
Voici le script du chapitre, réplique par réplique, dans l'ordre de lecture. Lis-le en entier pour comprendre la scène, qui parle à qui et sur quel ton :
${script.map(l => `${l.n}. ${l.vo}`).join('\n')}
` + (avant.length ? `\nFin du chapitre précédent, déjà traduite :\n${avant.join('\n')}\n` : '') +
    (deja.length ? `\nRépliques de ce chapitre déjà traduites, à suivre pour les noms, le tutoiement et le ton :\n${deja.map(d => `${d.n}. ${d.fr}`).join('\n')}\n` : '') +
    `
Traduis en ${LANGUE} UNIQUEMENT les répliques numéro ${lignes.map(l => l.n).join(', ')} :
- un vrai dialogue de BD : naturel, vivant, jamais mot à mot, avec les expressions qu'un francophone emploierait ;
- fidèle au sens, à l'émotion et au niveau de langue, avec les bons accents et la bonne ponctuation ;
- concis, car le texte doit tenir dans la bulle d'origine ;
- noms propres et termes récurrents identiques d'un bout à l'autre ; entre deux personnages, tutoiement par défaut s'ils sont proches ou du même âge, vouvoiement pour un supérieur ou un inconnu, et toujours le même choix ; genre des personnages respecté ;
- quand une phrase continue sur plusieurs répliques, garde le même découpage ;
- le texte vient d'une lecture automatique : corrige les fautes de lecture évidentes d'après le contexte.
Mets "fr": "" pour les crédits, les adresses de sites, les logos et les onomatopées purement décoratives.
Réponds uniquement par un tableau JSON avec une entrée par numéro demandé : [{"n": ${lignes[0].n}, "fr": "…"}].`;

  function lireJSON(t) {
    const a = t.indexOf('['), b = t.lastIndexOf(']');
    if (a < 0 || b < a) throw new Error("Réponse illisible de l'IA");
    return JSON.parse(t.slice(a, b + 1));
  }

  // Si un modèle traîne, on lance la même demande sur un autre et on garde la première réponse.
  async function demanderVite(usage, parts, champ) {
    if (usage === 'soigne') return demanderIA(usage, parts, champ);
    const suivi = {}, a = demanderIA(usage, parts, champ, null, suivi);
    const r = await Promise.race([a.then(v => ({ v })), pause(usage === 'lire' ? 10000 : 13000)]);
    if (r) return r.v;
    try { return await Promise.any([a, demanderIA(usage, parts, champ, suivi.modele)]); } catch (e) { throw (e.errors || [e])[0]; }
  }

  async function demanderIA(usage, parts, champ, sauf, suivi = {}) {
    const cle = GM_getValue('cle', '');
    let derniere = 'Aucun modèle disponible', minute = Infinity, epuises = 0;
    for (const modele of [...MODELES[usage]]) {
      if (modelesMorts.has(modele) || modele === sauf) continue;
      const att = quota.attente(modele);
      if (att === Infinity) { epuises++; continue; }
      if (att) { minute = Math.min(minute, att); continue; }
      suivi.modele = modele;
      const nom = modele.replace('gemini-', '');
      const reflexion = { thinkingConfig: { thinkingLevel: REFLEXION[modele] } };
      // si Gemini refuse un réglage, on en retire un à la fois
      const configs = [
        { ...reflexion, responseMimeType: 'application/json', responseJsonSchema: schema(champ) },
        { ...reflexion, responseMimeType: 'application/json' },
        reflexion, {},
      ];
      for (let essai = 0; essai < 3; essai++) {
        let r;
        quota.compter(modele);
        try {
          r = await requete({
            method: 'POST', timeout: DELAI[usage],
            url: `https://generativelanguage.googleapis.com/v1beta/models/${modele}:generateContent`,
            headers: { 'Content-Type': 'application/json', 'x-goog-api-key': cle },
            data: JSON.stringify({ contents: [{ role: 'user', parts }], generationConfig: configs[0] }),
          });
        } catch (e) {
          // trop lent : modèle suivant, et celui-ci passe en dernier pour la suite
          derniere = `Gemini ${nom} : ${e.message.toLowerCase()}`;
          MODELES[usage] = MODELES[usage].filter(m => m !== modele).concat(modele);
          break;
        }
        let j = {};
        try { j = JSON.parse(r.responseText); } catch (e) { /* géré plus bas */ }
        const msg = (j.error && j.error.message) || '';

        if (r.status === 200) {
          const cand = (j.candidates || [])[0];
          const bloque = (j.promptFeedback && j.promptFeedback.blockReason) ||
            (cand && /SAFETY|PROHIBITED|BLOCKLIST/.test(cand.finishReason || '') && cand.finishReason);
          if (bloque) { const e = new Error('Passage refusé par Gemini'); e.passer = true; throw e; }
          const texte = ((cand && cand.content && cand.content.parts) || []).filter(p => !p.thought).map(p => p.text || '').join('');
          try { return lireJSON(texte); } catch (e) { derniere = e.message; continue; }
        }
        if (r.status === 403 && /free.?tier/i.test(msg)) { const e = new Error('Offre gratuite indisponible pour ce projet Google'); e.fatal = true; throw e; }
        if (/api.?key/i.test(msg) || r.status === 401 || r.status === 403) {
          const e = new Error('Clé Gemini refusée (' + r.status + ')'); e.cle = true; throw e;
        }
        derniere = msg.slice(0, 120) || 'Erreur ' + r.status;
        if (r.status === 400) { if (configs.length > 1) { configs.shift(); essai--; continue; } break; }
        if (r.status === 404) { modelesMorts.add(modele); break; }
        if (r.status === 429) {
          if (/per.?day|limit: 0\b/i.test(r.responseText)) { quota.epuiser(modele, r.responseText); epuises++; break; }
          minute = Math.min(minute, 20000); break;
        }
        await pause(3000 * (essai + 1)); // 500, 503…
      }
    }
    if (minute < Infinity) { const e = new Error('Limite Gemini par minute atteinte'); e.attendre = minute; throw e; }
    if (epuises && epuises >= MODELES[usage].filter(m => !modelesMorts.has(m)).length) throw new Error(`Quota gratuit du jour épuisé, il repart à ${quota.retour()}`);
    throw new Error(derniere);
  }

  // Comic Neue Bold, © The Comic Neue Project Authors, licence SIL Open Font 1.1
  const URL_POLICE = 'https://cdn.jsdelivr.net/npm/@fontsource/comic-neue@6.0.0/files/comic-neue-latin-700-normal.woff2';
  // Répartit le travail entre les ouvriers ; les tâches urgentes passent devant.
  const equipe = (() => {
    const nb = Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 4) - 1)), file = [], libres = [];
    let local = null, demarre = null, tampon = null;
    const chezMoi = () => (local = local || creerAtelier(LARGEUR_MAX));
    const finir = (o, e) => {
      const t = o.tache; o.tache = null; clearTimeout(o.garde);
      if (t) e.data.erreur ? t.ko(new Error(e.data.erreur)) : t.ok(e.data.r);
      libres.push(o); servir();
    };
    const recruter = () => {
      const code = `const A=(${creerAtelier})(${LARGEUR_MAX});onmessage=async e=>{const{f,a}=e.data;try{const r=await A[f](...a);postMessage({r},f==='analyser'?r.map(x=>x.extrait):[])}catch(x){postMessage({erreur:String(x&&x.message||x)})}}`;
      try {
        if (typeof OffscreenCanvas === 'undefined') throw new Error('OffscreenCanvas absent');
        const u = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
        for (let i = 0; i < nb; i++) {
          const o = { w: new Worker(u), tache: null };
          o.w.onmessage = e => finir(o, e);
          o.w.onerror = () => { const t = o.tache; o.tache = null; o.mort = true; if (t) { t.secours = true; file.unshift(t); } servir(); };
          if (tampon) o.w.postMessage({ f: 'police', a: [tampon] }), o.tache = { ok() {}, ko() {} }; else libres.push(o);
          equipiers.push(o);
        }
      } catch (e) { console.warn('[Traducteur FR] calcul dans la page', e); }
    };
    const equipiers = [];
    const servir = () => {
      while (file.length) {
        const vivants = equipiers.some(o => !o.mort);
        if (!vivants || file[0].secours) {
          const t = file.shift();
          (async () => { await pause(0); return chezMoi()[t.f](...t.a); })().then(t.ok, t.ko);
          continue;
        }
        while (libres.length && libres[0].mort) libres.shift();
        if (!libres.length) return;
        const o = libres.shift(), t = file.shift();
        o.tache = t;
        // un ouvrier bloqué est remplacé par un calcul dans la page
        o.garde = setTimeout(() => { if (o.tache !== t) return; o.mort = true; o.tache = null; o.w.terminate(); t.secours = true; file.unshift(t); servir(); }, 60000);
        o.w.postMessage({ f: t.f, a: t.a });
      }
    };
    return {
      nb,
      preparer: () => (demarre = demarre || (async () => {
        try {
          const r = await requete({ method: 'GET', url: URL_POLICE, responseType: 'arraybuffer', timeout: 8000 });
          if (r.status === 200) tampon = r.response;
        } catch (e) { console.warn('[Traducteur FR] police', e); }
        recruter();
        if (tampon) chezMoi().police(tampon.slice(0)).catch(() => {});
      })()),
      faire: (f, a, urgent) => new Promise((ok, ko) => { const t = { f, a, ok, ko }; urgent ? file.unshift(t) : file.push(t); servir(); }),
    };
  })();

  // ---------- Mémoire (évite de repayer un chapitre déjà lu) ----------
  const cheminDe = u => new URL(u, location.href).pathname;
  const memoire = chemin => { const m = GM_getValue('m:' + chemin, null); return m && m.v === 3 ? m : null; };
  function memoriser(chemin, donnees) {
    GM_setValue('m:' + chemin, donnees);
    const idx = GM_getValue('index', []).filter(p => p !== chemin);
    idx.push(chemin);
    while (idx.length > CHAPITRES_EN_MEMOIRE) GM_setValue('m:' + idx.shift(), undefined);
    GM_setValue('index', idx);
  }

  const toile = (w, h) => { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; };

  // ---------- Planches d'extraits numérotés ----------
  // On y colle les textes découpés du chapitre ; chaque planche pleine part aussitôt en lecture.
  function classeur(surPlanche) {
    const LARG = 1000, HAUT = 1400;
    let c = null, ctx, x = 0, y = 0, rang = 0, premier = 0, dernier = 0, nb = 0;
    const fermer = () => {
      if (!c) return;
      const f = toile(LARG, Math.max(64, Math.min(HAUT, y + rang + 8)));
      f.getContext('2d').drawImage(c, 0, 0); c.width = 0; c = null; nb++;
      surPlanche(f.toDataURL('image/jpeg', 0.75).split(',')[1], premier, dernier);
    };
    const ouvrir = n => { c = toile(LARG, HAUT); ctx = c.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, LARG, HAUT); x = 8; y = 8; rang = 0; premier = n; };
    const ajouter = (img, hl, n) => {
      const w = img.width, h = img.height;
      const e = Math.min(Math.max(0.6, Math.min(1.7, 24 / hl)), (LARG - 16) / w, (HAUT - 60) / h), W = Math.round(w * e), H = Math.round(h * e);
      if (c && dernier - premier + 1 >= 30) fermer();
      if (!c) ouvrir(n);
      if (x + W > LARG - 8) { x = 8; y += rang + 10; rang = 0; }
      if (y + H + 34 > HAUT) { fermer(); ouvrir(n); }
      ctx.fillStyle = '#d00'; ctx.font = '700 24px sans-serif'; ctx.textAlign = 'left'; ctx.textBaseline = 'top';
      ctx.fillText(String(n), x, y);
      ctx.drawImage(img, x, y + 28, W, H); img.close();
      ctx.strokeStyle = '#d00'; ctx.lineWidth = 2; ctx.strokeRect(x, y + 28, W, H);
      x += Math.max(W, 56) + 14; rang = Math.max(rang, H + 28); dernier = n;
    };
    return { ajouter, fermer, debut: () => { if (!nb) fermer(); } };
  }

  // ---------- Images du chapitre ----------
  function reserve(urls) {
    const blobs = new Map();
    const blob = i => {
      if (!blobs.has(i)) { const p = chargerBlob(urls[i]); p.catch(() => {}); blobs.set(i, p); }
      return blobs.get(i);
    };
    return { n: urls.length, blob, oublier: i => blobs.delete(i) };
  }

  // Limite le nombre de travaux simultanés.
  function guichet(max) {
    let n = 0; const file = [];
    return async f => {
      if (n >= max) await new Promise(ok => file.push(ok)); else n++;
      try { return await f(); } finally { const s = file.shift(); if (s) s(); else n--; }
    };
  }
  const gemini = guichet(EN_PARALLELE);

  // ---------- Demandes avec reprise ----------
  class Arret extends Error {}
  async function insister(faire, dire, continuer) {
    for (let essai = 0; ; essai++) {
      if (!continuer()) throw new Arret();
      try { return await gemini(faire); } catch (e) {
        if (e.cle || e.fatal || e.passer || /Quota/.test(e.message) || essai >= (e.attendre ? 14 : 5)) throw e;
        if (e.attendre) dire(`Limite Gemini par minute, reprise dans ${Math.ceil(e.attendre / 1000)} s`);
        await pause(e.attendre ? Math.min(30000, e.attendre) : 1500 * (essai + 1));
      }
    }
  }

  // Une seule scène refusée ne doit pas bloquer le reste : on coupe en deux jusqu'à l'isoler.
  async function traduireLignes(ctx, lignes, tour = 0) {
    if (!lignes.length) return [];
    const { titre, script, deja, avant, dire, continuer } = ctx;
    try {
      const rep = await insister(() => demanderVite(ctx.usage, [{ text: consigneTraduire(titre, script, lignes, deja(), avant) }], 'fr'), dire, continuer);
      const ok = rep.filter(r => lignes.some(l => l.n === r.n)), vus = new Set(ok.map(r => r.n)), oublies = lignes.filter(l => !vus.has(l.n));
      return oublies.length && tour < 2 ? ok.concat(await traduireLignes(ctx, oublies, tour + 1)) : ok;
    } catch (e) {
      if (!e.passer) throw e;
      // le script entier peut suffire à faire refuser : on ne garde que le voisinage
      if (lignes.length <= 5) return []; // passage refusé : il reste en version originale
      const m = lignes.length >> 1, moities = [lignes.slice(0, m), lignes.slice(m)];
      return (await Promise.all(moities.map(l => traduireLignes({ ...ctx, script: l }, l, tour)))).flat();
    }
  }

  // ---------- Préparation d'un chapitre ----------
  // surLot(lot) est appelé dès que toutes les bulles d'un groupe d'images sont traduites.
  async function preparerChapitre({ chemin, titre, res, dire, continuer, fond = false, surLot = () => {}, temps = {} }) {
    await equipe.preparer();
    const debut = performance.now(), marque = k => { temps[k] = Math.round((performance.now() - debut) / 100) / 10; };
    const serie = chemin.split('/')[2], avant = GM_getValue('s:' + serie, []);
    const lots = [], bulles = new Map(), vo = new Map(), fr = new Map(), lectures = [], traductions = [];
    let n = 0, panne = null, toutLu = false, lancees = 0, vues = 0;
    const echouer = e => { if (!panne) panne = e; };
    const verifier = () => { if (!continuer()) throw new Arret(); if (panne) throw panne; };

    // un groupe est prêt quand chacune de ses bulles est traduite ou écartée
    const livrer = () => {
      for (const l of lots) {
        if (l.livre || !l.complet || !l.bulles.every(b => fr.has(b.n))) continue;
        l.livre = true;
        surLot({ de: l.de, nb: l.nb, bulles: finales(l) });
      }
    };
    const finales = l => l.bulles.map(b => ({ x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1, sens: b.sens, lisse: b.lisse, hl: b.hl, texte: fr.get(b.n) || '' })).filter(b => /[\p{L}\p{N}!?]/u.test(b.texte));

    const script = () => [...vo.keys()].sort((a, b) => a - b).filter(k => vo.get(k)).map(k => ({ n: k, vo: vo.get(k) }));
    const traduire = lignes => {
      const ctx = { usage: fond ? 'soigne' : 'vite', titre, script: script(), avant, dire, continuer, deja: () => [...fr].filter(e => e[1]).slice(-25).map(e => ({ n: e[0], fr: e[1] })) };
      traductions.push(traduireLignes(ctx, lignes).then(rep => {
        rep.forEach(r => fr.set(r.n, String(r.fr || '').trim()));
        lignes.forEach(l => { if (!fr.has(l.n)) fr.set(l.n, ''); });
        livrer();
      }).catch(echouer));
    };

    // Dès qu'un passage est lu, il part en traduction avec tout ce qui a déjà été lu comme contexte.
    const avancerTraduction = () => {
      if (fond && !toutLu) return; // préparé d'avance : tout le chapitre d'un bloc, en qualité
      const taille = fond ? 150 : REPLIQUES_LOT;
      let fin = lancees; while (vo.has(fin + 1)) fin++;
      const pret = script().filter(l => l.n > lancees && l.n <= fin);
      if (!toutLu && pret.length < (traductions.length ? REPLIQUES_LOT * 0.6 : 5)) return;
      lancees = fin;
      const k = Math.ceil(pret.length / taille), t = Math.ceil(pret.length / k);
      for (let i = 0; i < pret.length; i += t) traduire(pret.slice(i, i + t));
    };

    const lire = async (images, a, b) => {
      try {
        const rep = await insister(() => demanderVite('lire', [{ text: consigneLire(a, b) }, ...images.map(data => ({ inlineData: { mimeType: 'image/jpeg', data } }))], 'vo'), dire, continuer);
        for (const r of rep) {
          const z = bulles.get(r.n); if (!z || r.n < a || r.n > b) continue;
          // le texte lu doit correspondre au nombre de lettres repérées, sinon c'est du dessin
          const t = String(r.vo || '').replace(/\s+/g, ' ').trim(), lu = (t.match(/[\p{L}\p{N}!?]/gu) || []).length;
          vo.set(r.n, lu >= 2 && lu >= z.lettres * 0.15 && lu <= z.lettres * 4 + 6 ? t : '');
        }
      } catch (e) { if (!e.passer) { echouer(e); return; } }
      for (let k = a; k <= b; k++) { if (!vo.has(k)) vo.set(k, ''); if (!vo.get(k)) fr.set(k, ''); }
      livrer(); avancerTraduction();
    };
    // plusieurs planches par demande, pour économiser le quota ; la toute première part seule
    let pile = [], debutPile = 0, finPile = 0;
    const envoyer = () => { if (pile.length) { lectures.push(lire(pile, debutPile, finPile)); pile = []; } };
    const planche = classeur((b64, a, b) => {
      if (!pile.length) debutPile = a;
      pile.push(b64); finPile = b;
      if (pile.length >= (fond ? 3 : 2) || (!fond && !lectures.length)) envoyer();
    });

    // 1. images : chargées, mesurées et analysées en parallèle, rangées dans l'ordre
    const mesures = [], mesure = i => (mesures[i] = mesures[i] || res.blob(i).then(b => equipe.faire('mesurer', [b])).catch(() => null));
    const analyses = guichet(equipe.nb + 1), attente = [];
    for (let i = 0; i < res.n;) {
      verifier();
      for (let k = i; k < Math.min(res.n, i + 8); k++) mesure(k);
      const lot = []; let h = 0, k = i;
      for (; k < res.n; k++) {
        const m = await mesure(k);
        if (!m) { if (!lot.length) k++; break; } // image cassée : laissée telle quelle
        if (lot.length && h + m.h > HAUTEUR_LOT && (h + m.h > HAUTEUR_LOT * 2 || lot[lot.length - 1].vide)) break;
        lot.push(m); h += m.h; if (k + 8 < res.n) mesure(k + 8);
      }
      if (lot.length) {
        const de = i, nb = lot.length;
        attente.push(analyses(async () => equipe.faire('analyser', [await Promise.all(lot.map((_, j) => res.blob(de + j)))])).then(r => {
          return { de, nb, r };
        }));
      }
      i = k;
      // range ce qui est prêt, sans bloquer la suite
      while (attente.length > equipe.nb + 2) await ranger(attente.shift());
    }
    async function ranger(p) {
      const { de, nb, r } = await p;
      verifier();
      const l = { de, nb, bulles: r.map(x => ({ n: ++n, ...x.bulle })) };
      l.bulles.forEach((b, j) => { bulles.set(b.n, b); planche.ajouter(r[j].extrait, b.hl, b.n); });
      l.complet = true; lots.push(l); vues += nb;
      if (n >= 6) planche.debut(); // le premier écran n'attend pas une planche pleine
      dire(`Lecture du chapitre ${vues}/${res.n}`);
      if (!l.bulles.length) livrer();
    }
    while (attente.length) await ranger(attente.shift());
    planche.fermer(); envoyer();
    marque('reperage');

    // 2. lecture puis traduction
    await Promise.all(lectures); verifier(); marque('lecture');
    toutLu = true;
    const total = script().length;
    dire(`Traduction (${total} répliques)…`);
    if (n > 5 && !total) throw new Error("Gemini n'a rien pu lire");
    avancerTraduction();
    for (let k = 0; k < traductions.length; k++) await traductions[k];
    verifier(); marque('traduction');
    if (total > 5 && ![...fr.values()].some(Boolean)) { const e = new Error('Gemini refuse ce chapitre'); e.fatal = true; e.chapitre = true; throw e; }

    const fin = [...fr].sort((a, b) => a[0] - b[0]).map(e => e[1]).filter(Boolean).slice(-15);
    if (fin.length) GM_setValue('s:' + serie, fin);
    const donnees = { v: 3, pages: res.n, lots: lots.map(l => ({ de: l.de, nb: l.nb, bulles: finales(l) })) };
    memoriser(chemin, donnees);
    return donnees;
  }

  // ---------- Lecture à l'écran ----------
  let actif = false, vf = true, enCours = false, avanceLancee = false;
  let pages = [];

  function afficher(p) {
    const src = vf && p.fr ? p.fr : p.url;
    if (!p.fr || p.img.src === src) return;
    ['srcset', 'data-src', 'data-lazy-src', 'data-original'].forEach(a => p.img.removeAttribute(a));
    p.img.src = src;
  }

  // Images finies gardées sur le téléphone : un chapitre préparé s'ouvre sans aucun calcul.
  const stock = (() => {
    const attendre = q => new Promise((ok, ko) => { q.onsuccess = () => ok(q.result); q.onerror = () => ko(q.error); });
    let base = null;
    const ouvrir = () => (base = base || new Promise((ok, ko) => {
      const q = indexedDB.open('traducteur-webtoon-fr', 1);
      q.onupgradeneeded = () => q.result.createObjectStore('chapitres', { keyPath: 'chemin' }).createIndex('date', 'date');
      q.onsuccess = () => ok(q.result); q.onerror = () => ko(q.error);
    }));
    const table = async mode => (await ouvrir()).transaction('chapitres', mode).objectStore('chapitres');
    const sur = f => async (...a) => { try { return await f(...a); } catch (e) { console.warn('[Traducteur FR] stockage', e); return null; } };
    return {
      lire: sur(async chemin => attendre((await table('readonly')).get(chemin))),
      contient: sur(async chemin => !!(await attendre((await table('readonly')).count(chemin)))),
      effacer: sur(async chemin => attendre((await table('readwrite')).delete(chemin))),
      prets: sur(async () => attendre((await table('readonly')).index('date').getAllKeys())),
      // Renvoie true seulement si les images sont vraiment enregistrées.
      ecrire: sur(async (chemin, nb, images) => {
        for (let essai = 0; ; essai++) {
          try {
            const t = await table('readwrite');
            await new Promise((ok, ko) => {
              const tx = t.transaction; tx.oncomplete = ok; tx.onerror = tx.onabort = () => ko(tx.error || new Error('enregistrement refusé'));
              t.put({ chemin, nb, images, date: Date.now() });
            });
            break;
          } catch (e) {
            // plus de place : on libère d'abord les chapitres déjà lus
            const lus = GM_getValue('finis', []), cles = await attendre((await table('readonly')).index('date').getAllKeys());
            const c = cles.find(k => k !== chemin && lus.includes(k));
            if (!c || essai > 20) throw e;
            await attendre((await table('readwrite')).delete(c));
          }
        }
        const cles = await attendre((await table('readonly')).index('date').getAllKeys());
        for (const c of cles.slice(0, Math.max(0, cles.length - CHAPITRES_STOCKES))) await attendre((await table('readwrite')).delete(c));
        return true;
      }),
    };
  })();

  // Rend un groupe d'images ; surImage(index, blob) pour chaque page modifiée.
  async function rendreLot(res, l, surImage, urgent) {
    const ids = [...Array(l.nb).keys()].map(j => l.de + j);
    const images = await equipe.faire('rendre', [await Promise.all(ids.map(res.blob)), l.bulles], urgent);
    images.forEach((b, j) => { if (b) surImage(ids[j], b); res.oublier(ids[j]); });
  }

  // Met en page les groupes prêts, en commençant par ce que tu es en train de regarder.
  function metteurEnPage(res) {
    const reste = [], images = {}; let vols = 0, fini = null, ferme = false;
    const dist = l => { const r = pages[l.de].img.getBoundingClientRect(), f = pages[l.de + l.nb - 1].img.getBoundingClientRect(); return f.bottom < 0 ? 1e6 - f.bottom : Math.max(0, r.top); };
    const suite = () => {
      if (ferme && !vols && (!reste.length || !actif)) { if (fini) fini(images); return; }
      while (reste.length && vols < equipe.nb && actif) {
        let k = 0, best = Infinity;
        reste.forEach((l, i) => { const d = dist(l); if (d < best) { best = d; k = i; } });
        const l = reste.splice(k, 1)[0]; vols++;
        rendreLot(res, l, (i, b) => { images[i] = b; montrer(i, b); }, true)
          .catch(e => console.warn('[Traducteur FR] mise en page', e)).then(() => { vols--; suite(); });
      }
    };
    return {
      ajouter(l) { if (!l.bulles.length) return; reste.push(l); suite(); },
      terminer: () => new Promise(ok => { ferme = true; fini = ok; suite(); }),
    };
  }
  const montrer = (i, blob) => { const p = pages[i]; if (p.fr) URL.revokeObjectURL(p.fr); p.fr = URL.createObjectURL(blob); afficher(p); };

  // Un chapitre lu jusqu'au bout est effacé quand tu en as terminé un autre et que tu passes à la suite.
  let suiviFin = false;
  function suivreFin(chemin) {
    if (suiviFin) return; suiviFin = true;
    const voir = () => {
      const p = pages[pages.length - 1];
      if (!p || !p.fr && !pages.some(x => x.fr) || scrollY < innerHeight || p.img.getBoundingClientRect().top > innerHeight) return;
      window.removeEventListener('scroll', voir);
      GM_setValue('finis', GM_getValue('finis', []).filter(c => c !== chemin).concat(chemin).slice(-200));
    };
    window.addEventListener('scroll', voir, { passive: true });
  }
  async function effacerLus(chemin) {
    const lus = GM_getValue('finis', []).filter(c => c !== chemin);
    const prets = new Set(await stock.prets() || []);
    for (const c of lus.slice(0, -1)) if (prets.has(c)) await stock.effacer(c);
  }

  const titreDe = doc => ((doc.querySelector('h1') || {}).textContent || doc.title || '').replace(/\s+/g, ' ').trim();

  async function lancer() {
    if (enCours) return;
    enCours = true;
    const debut = performance.now(), temps = {}, chemin = location.pathname;
    try {
      const imgs = [...document.querySelectorAll(SELECTEUR)];
      if (!pages.length) pages = imgs.map(img => ({ img, url: urlImage(img) }));
      if (!pages.length) { etat('Aucune image trouvée sur cette page', 6000); return; }
      GM_setValue('lu:' + chemin.split('/')[2], chemin);
      suivreFin(chemin); effacerLus(chemin);
      if (pages.some(p => p.fr)) { pages.forEach(afficher); prendreAvance(); return; }

      const tout = await stock.lire(chemin);
      if (tout && tout.nb === pages.length) {
        Object.keys(tout.images).forEach(i => montrer(+i, tout.images[i]));
        etat('Chapitre prêt', 2500);
        prendreAvance();
        return;
      }
      const res = reserve(pages.map(p => p.url)), page = metteurEnPage(res), donnees = memoire(chemin);
      if (donnees && donnees.pages === pages.length) {
        etat('Mise en page…');
        await equipe.preparer(); donnees.lots.forEach(page.ajouter);
      } else {
        etat('Lecture du chapitre…');
        await preparerChapitre({ chemin, titre: titreDe(document), res, dire: etat, continuer: () => actif, surLot: page.ajouter, temps });
        etat('Mise en page…');
      }
      const images = await page.terminer();
      if (!actif) return;
      const s = Math.round((performance.now() - debut) / 1000);
      etat(`Chapitre prêt en ${s} s` + (temps.traduction ? ` (repérage ${Math.round(temps.reperage)}, lecture ${Math.round(temps.lecture)}, traduction ${Math.round(temps.traduction)})` : ''), 10000);
      await stock.ecrire(chemin, pages.length, images);
      prendreAvance();
    } catch (e) {
      if (e instanceof Arret) return;
      console.warn('[Traducteur FR]', e);
      if (e.cle) { GM_setValue('cle', ''); arreter(e.message + '. Touche FR pour la ressaisir.'); } else arreter(e.message + '. Touche FR pour réessayer.');
    } finally { enCours = false; }
  }

  // ---------- Chapitres préparés d'avance ----------
  const lienSuivant = doc => {
    const a = doc.querySelector('a.navi-change-chapter-btn-next, a[class*="btn-next"]'), h = a && a.getAttribute('href');
    if (!h) return null;
    const u = new URL(h, location.href);
    return u.host === location.host && /^\/manga\/[^/]+\/[^/]+/.test(u.pathname) ? u.href : null;
  };

  // Traduit et met en page un chapitre sans l'ouvrir. Renvoie l'adresse du suivant.
  async function preparerAilleurs(url, dire, continuer) {
    const r = await requete({ method: 'GET', url, timeout: DELAI_IMAGE });
    if (r.status !== 200) throw new Error('Page du chapitre indisponible (' + r.status + ')');
    const doc = new DOMParser().parseFromString(r.responseText, 'text/html'), suivant = lienSuivant(doc), chemin = cheminDe(url);
    if (await stock.contient(chemin)) return { suivant, neuf: false };
    const urls = [...doc.querySelectorAll(SELECTEUR)].map(i => urlImage(i));
    if (!urls.length) return { suivant, neuf: false };
    const res = reserve(urls); let donnees = memoire(chemin);
    await equipe.preparer();
    if (!donnees || donnees.pages !== urls.length) donnees = await preparerChapitre({ chemin, titre: titreDe(doc), res, dire, continuer, fond: true });
    dire('Mise en page…');
    const images = {};
    await Promise.all(donnees.lots.filter(l => l.bulles.length).map(l => rendreLot(res, l, (i, b) => { images[i] = b; }, false)));
    if (!await stock.ecrire(chemin, urls.length, images)) { const e = new Error("Plus assez de place sur le téléphone"); e.fatal = true; throw e; }
    return { suivant, neuf: true };
  }

  // Pendant que tu lis, les chapitres suivants se préparent, tant qu'il reste assez de quota.
  async function prendreAvance() {
    if (avanceLancee || !actif) return;
    avanceLancee = true;
    let url = lienSuivant(document);
    try {
      for (let k = 1; k <= CHAPITRES_AVANCE && url && actif; k++) {
        if (quota.reste() < RESERVE) { etat('Chapitres suivants en pause : quota du jour bientôt atteint', 6000); return; }
        const { suivant, neuf } = await preparerAilleurs(url, () => {}, () => actif);
        if (neuf) etat(k === 1 ? 'Chapitre suivant prêt' : `${k} chapitres prêts d'avance`, 3000);
        url = suivant;
      }
    } catch (e) { if (!(e instanceof Arret)) console.warn('[Traducteur FR] avance', e); } finally { avanceLancee = false; }
  }

  // Page d'une série : préparer plusieurs chapitres d'un coup.
  const chapitresSerie = () => {
    const base = location.pathname.replace(/\/$/, '') + '/', vus = new Map();
    document.querySelectorAll('a[href]').forEach(a => { const c = cheminDe(a.href); if (c.startsWith(base) && c.length > base.length && !vus.has(c)) vus.set(c, { chemin: c, nom: a.textContent.replace(/\s+/g, ' ').trim() || c.split('/').pop() }); });
    return [...vus.values()].reverse(); // le site liste du plus récent au plus ancien
  };
  const cleFile = () => 'file:' + location.pathname.split('/')[2];
  // Chaque onglet a son numéro, gardé quand la page se recharge : on ne se bloque pas soi-même.
  const onglet = (() => { try { return sessionStorage.trfr || (sessionStorage.trfr = String(Math.random())); } catch (e) { return 'x'; } })();
  const battre = () => GM_setValue('battement', { t: Date.now(), onglet });
  const autreOnglet = () => { const b = GM_getValue('battement', null); return !!b && b.onglet !== onglet && Date.now() - b.t < 30000; };

  async function ouvrirSerie() {
    const l = chapitresSerie();
    if (!l.length) { etat('Aucun chapitre trouvé sur cette page', 5000); return; }
    const lu = l.findIndex(c => c.chemin === GM_getValue('lu:' + location.pathname.split('/')[2], ''));
    const prets = new Set(await stock.prets() || []);
    depart.textContent = '';
    l.forEach((c, i) => { const o = document.createElement('option'); o.value = i; o.textContent = (prets.has(c.chemin) ? '✓ ' : '') + c.nom; depart.appendChild(o); });
    // premier chapitre ni lu ni déjà prêt
    let d = lu + 1; while (d < l.length - 1 && prets.has(l[d].chemin)) d++;
    depart.value = String(Math.min(l.length - 1, d));
    const file = GM_getValue(cleFile(), null);
    $('#reprendre').hidden = !file;
    if (file) $('#reprendre').textContent = `Reprendre (${file.length} restants)`;
    $('#infoquota').textContent = `Quota estimé restant : environ ${Math.floor(Math.max(0, quota.reste() - RESERVE) / 10)} chapitres aujourd'hui. ${prets.size} gardés sur ${CHAPITRES_STOCKES}.`;
    serie.hidden = false;
  }
  const preparerSerie = nb => preparerFile(chapitresSerie().slice(+depart.value, +depart.value + nb));

  // La liste restante est enregistrée après chaque chapitre : si l'onglet se ferme, on repart de là.
  async function preparerFile(l) {
    if (actif) return;
    serie.hidden = true;
    if (autreOnglet()) { etat('Une préparation tourne dans un autre onglet. Si tu viens de le fermer, réessaie dans 30 secondes.', 10000); return; }
    actif = true; GM_setValue('auto', true); GM_setValue('stop:' + cleFile(), undefined); peindre();
    const cle = cleFile(), total = l.length, rates = [];
    let reste = l.slice(), faits = 0, suite = 0, verrou = null;
    GM_setValue(cle, reste); battre();
    const coeur = setInterval(battre, 10000), quitter = () => GM_setValue('battement', null);
    window.addEventListener('pagehide', quitter);
    const eveil = async () => { try { if (document.visibilityState === 'visible') verrou = await navigator.wakeLock.request('screen'); } catch (e) { /* l'écran peut s'éteindre */ } };
    const dormir = () => { if (verrou) verrou.release().catch(() => {}); verrou = null; };
    document.addEventListener('visibilitychange', eveil);
    const attendreQuota = async () => {
      dormir();
      while (quota.reste() < RESERVE) {
        etat(`${faits}/${total} chapitres prêts. Quota du jour atteint, reprise à ${quota.retour()} si cet onglet reste ouvert, sinon en rouvrant cette page.`);
        for (let k = 0; k < 30; k++) { if (!actif) throw new Arret(); await pause(1000); }
      }
      await eveil();
    };
    await eveil();
    try {
      while (reste.length) {
        if (!actif) throw new Arret();
        const c = reste[0], dire = t => etat(`${c.nom} (${total - reste.length + 1}/${total}) : ${t}`);
        try {
          if (!await stock.contient(c.chemin)) {
            if (quota.reste() < RESERVE) await attendreQuota();
            dire('chargement…');
            await insisterChapitre(() => preparerAilleurs(location.origin + c.chemin, dire, () => actif));
          }
          faits++; suite = 0;
        } catch (e) {
          if (e instanceof Arret || e.cle || e.fatal && !e.chapitre) throw e;
          if (/Quota/.test(e.message) && quota.reste() < RESERVE) { await attendreQuota(); continue; }
          if (/Quota/.test(e.message)) throw e;
          console.warn('[Traducteur FR] chapitre', c.nom, e);
          // un chapitre abîmé est sauté ; deux de suite, c'est plutôt la connexion
          if (++suite >= 2) { reste = [rates.pop(), ...reste]; GM_setValue(cle, reste); throw e; }
          rates.push(c);
        }
        reste = reste.slice(1); GM_setValue(cle, reste.length ? reste : undefined);
      }
      etat(`${faits} chapitres prêts, tu peux lire` + (rates.length ? `. Non préparés : ${rates.map(c => c.nom).join(', ')}` : ''));
    } catch (e) {
      if (!(e instanceof Arret)) { console.warn('[Traducteur FR] série', e); etat(`${faits}/${total} chapitres prêts. ${e.message}. Touche FR pour reprendre.`); }
      if (e.cle) GM_setValue('cle', '');
    } finally {
      clearInterval(coeur); quitter(); window.removeEventListener('pagehide', quitter); document.removeEventListener('visibilitychange', eveil);
      actif = false; peindre(); dormir();
    }
  }
  async function insisterChapitre(f) {
    for (let k = 0; ; k++) {
      try { return await f(); } catch (e) { if (k >= 2 || e instanceof Arret || e.cle || e.fatal || /Quota/.test(e.message)) throw e; await pause(k ? 15000 : 4000); }
    }
  }

  // ---------- Bouton ----------
  ombre.innerHTML = `<style>
    :host{all:initial}
    *{box-sizing:border-box}
    #bas{position:fixed;right:12px;bottom:84px;z-index:2147483647;display:flex;align-items:center;gap:8px;font:600 14px system-ui,sans-serif}
    button{font:700 16px system-ui,sans-serif;color:#fff;background:#444;border:2px solid #fff}
    #fr{width:56px;height:56px;border-radius:50%;box-shadow:0 2px 8px #0008}
    select{width:100%;font:16px system-ui,sans-serif;padding:12px;margin:8px 0 14px;border:2px solid #888;border-radius:8px;background:#fff;color:#111}
    #fr.on,#ok,.prep{background:#1f6feb}
    span{background:#111d;color:#fff;padding:8px 12px;border-radius:8px;max-width:60vw}
    span:empty{display:none}
    .carte{position:fixed;left:12px;right:12px;top:80px;z-index:2147483647;background:#fff;color:#111;padding:16px;border-radius:12px;box-shadow:0 4px 24px #000a;font:16px/1.4 system-ui,sans-serif}
    .carte[hidden]{display:none}
    input{width:100%;font:16px monospace;padding:12px;margin:12px 0;border:2px solid #888;border-radius:8px;background:#fff;color:#111}
    .carte button{padding:12px 18px;border-radius:8px;border:0;margin-right:8px}
    .rang{display:flex;gap:8px;margin-bottom:10px}.rang button{flex:1;padding:12px 0;margin:0}
    #reprendre{display:block;width:100%;margin:0 0 10px}#reprendre[hidden]{display:none}
    small{display:block;color:#666;margin-top:10px}
  </style>
  <div id="bas"><span></span><button id="fr">FR</button></div>
  <div id="cle" class="carte" hidden><b>Colle ta clé Gemini ici</b>
    <input type="text" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="Clé de aistudio.google.com">
    <button id="ok">Enregistrer</button><button id="non">Annuler</button>
    <small>Elle reste dans Violentmonkey, sur ton téléphone. Version 4.1</small></div>
  <div id="serie" class="carte" hidden><b>Préparer des chapitres à l'avance</b><br>À partir de :
    <select id="depart"></select>
    <button class="prep" id="reprendre" hidden></button><div class="rang"><button class="prep" id="p5">5</button><button class="prep" id="p10">10</button><button class="prep" id="p20">20</button><button class="prep" id="p30">30</button><button class="prep" id="p50">50</button></div><button id="fermer">Fermer</button>
    <small>Garde cet onglet ouvert pendant la préparation. <span2 id="infoquota"></span2></small></div>`;
  const $ = q => ombre.querySelector(q);
  const bouton = $('#fr'), bulle = $('span'), panneau = $('#cle'), champ = $('input'), serie = $('#serie'), depart = $('#depart');

  let minuterie;
  function etat(t, duree) {
    clearTimeout(minuterie);
    bulle.textContent = t;
    if (duree) minuterie = setTimeout(() => { bulle.textContent = ''; }, duree);
  }
  function peindre() { bouton.className = actif && vf ? 'on' : ''; bouton.textContent = actif && !vf ? 'VO' : 'FR'; }
  function arreter(msg) { actif = false; GM_setValue('auto', false); peindre(); etat(msg); }

  function demanderCle() { panneau.hidden = false; champ.value = ''; champ.focus(); }
  function enregistrerCle() {
    const c = champ.value.replace(/\s+/g, '');
    if (c.length < 20) { etat('Cette clé est trop courte, recopie-la en entier.', 6000); return; }
    GM_setValue('cle', c); champ.value = ''; panneau.hidden = true;
    demarrer();
  }
  function demarrer() {
    if (!GM_getValue('cle', '')) { demanderCle(); return; }
    if (estSerie) { ouvrirSerie(); return; }
    if (!estChapitre) { etat('Clé enregistrée. Ouvre un chapitre pour traduire.', 6000); return; }
    actif = true; vf = true; GM_setValue('auto', true);
    peindre(); pages.forEach(afficher); lancer();
  }

  // 1er appui : traduire. Appuis suivants : basculer français / original.
  action = el => {
    if (!el) return;
    if (el.id === 'ok') { enregistrerCle(); return; }
    if (el.id === 'non') { panneau.hidden = true; return; }
    if (el.id === 'fermer') { serie.hidden = true; return; }
    if (el.id === 'reprendre') { preparerFile(GM_getValue(cleFile(), [])); return; }
    if (/^p\d+$/.test(el.id)) { preparerSerie(+el.id.slice(1)); return; }
    if (el !== bouton) { if (el === bulle) etat(''); return; }
    if (!actif) { demarrer(); return; }
    if (estSerie) { actif = false; peindre(); GM_setValue('stop:' + cleFile(), true); etat('Préparation arrêtée. Touche FR pour la reprendre.', 6000); return; }
    vf = !vf; peindre(); pages.forEach(afficher);
    etat(vf ? 'Français' : 'Original', 1500);
    if (vf) lancer();
  };

  GM_registerMenuCommand('Changer la clé Gemini', demanderCle);
  GM_registerMenuCommand('Arrêter la traduction automatique', () => arreter('Traduction arrêtée'));
  GM_registerMenuCommand('Quota Gemini du jour', () => etat(`Demandes du jour : ${quota.resume()}. Remise à zéro à ${quota.retour()}.`));
  GM_registerMenuCommand('Retraduire ce chapitre', async () => { GM_setValue('m:' + location.pathname, undefined); await stock.effacer(location.pathname); location.reload(); });

  GM_registerMenuCommand('Effacer tous les chapitres préparés', async () => { for (const c of await stock.prets() || []) await stock.effacer(c); etat('Chapitres effacés du téléphone', 4000); });

  function installer() {
    document.body.appendChild(hote);
    // préparation interrompue par la fermeture de l'onglet : elle reprend seule (pas si tu l'as arrêtée toi-même)
    const reprendre = () => {
      if (actif || !serie.hidden || !GM_getValue(cleFile(), null) || GM_getValue('stop:' + cleFile(), false) || !GM_getValue('cle', '')) return;
      if (autreOnglet()) setTimeout(reprendre, 8000); else preparerFile(GM_getValue(cleFile(), []));
    };
    if (estSerie) reprendre();
    if (estChapitre && GM_getValue('auto', false) && GM_getValue('cle', '')) demarrer();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', installer); else installer();
})();
