// ==UserScript==
// @name         Traducteur Webtoon FR
// @namespace    traducteur-webtoon-fr
// @version      1.2.0
// @description  Traduit les bulles en français et écrit le texte directement dans l'image
// @match        https://mangadna.com/*
// @match        https://www.mangadna.com/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @connect      mangadna.com
// @connect      generativelanguage.googleapis.com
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
  // Essayés dans l'ordre : si un modèle est épuisé ou retiré, on passe au suivant.
  // Les plus rapides d'abord ; la valeur est le niveau de réflexion le plus bas accepté.
  const REFLEXION = { 'gemini-3.5-flash-lite': 'minimal', 'gemini-3.6-flash': 'minimal', 'gemini-3.1-flash-lite': 'minimal', 'gemini-3.8-flash': 'low' };
  let MODELES = Object.keys(REFLEXION);
  const DELAI_IA = 45000, DELAI_IMAGE = 25000;
  const HAUTEUR_PREMIER = 1800; // premier lot plus petit : résultat visible plus vite
  const HAUTEUR_LOT = 5000;   // hauteur max d'images envoyées par requête
  const HAUTEUR_TUILE = 1300; // hauteur max d'un morceau vu par l'IA
  const LARGEUR_MAX = 1000;
  const PAUSE_MS = 4000;      // pause entre deux requêtes (limite par minute)
  const AVANCE_ECRANS = 4;    // écrans traduits en avance pendant la lecture
  const CHAPITRES_EN_MEMOIRE = 40;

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

  async function chargerImage(url) {
    const opts = { method: 'GET', url, responseType: 'blob', timeout: DELAI_IMAGE };
    let r = await requete({ ...opts, headers: { Referer: location.origin + '/' } }).catch(() => ({}));
    if (r.status !== 200) r = await requete(opts).catch(e => { throw new Error('Image du site : ' + e.message.toLowerCase()); });
    if (r.status !== 200 || !r.response) throw new Error('Image refusée (' + r.status + ')');
    return createImageBitmap(r.response);
  }

  // ---------- Lecture des pixels ----------
  function lecteur(cv) {
    const { width: W, height: H } = cv;
    const d = cv.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H).data;
    const px = (x, y) => { const i = (y * W + x) * 4; return [d[i], d[i + 1], d[i + 2]]; };
    const proche = (x, y, c, tol) => {
      const i = (y * W + x) * 4;
      return Math.abs(d[i] - c[0]) + Math.abs(d[i + 1] - c[1]) + Math.abs(d[i + 2] - c[2]) <= tol;
    };
    // part des pixels d'un segment qui ont la couleur du fond
    const part = (x0, y0, x1, y1, c, tol) => {
      let n = 0, bon = 0;
      if (y0 === y1) for (let x = x0; x <= x1; x += 2) { n++; if (proche(x, y0, c, tol)) bon++; }
      else for (let y = y0; y <= y1; y += 2) { n++; if (proche(x0, y, c, tol)) bon++; }
      return n ? bon / n : 0;
    };
    return { W, H, px, proche, part };
  }

  // Coupe la bande sur des lignes unies, pour ne jamais trancher une bulle.
  function couper(L) {
    const unie = y => L.part(0, y, L.W - 1, y, L.px(L.W >> 1, y), 36) > 0.985;
    const tuiles = [];
    let y0 = 0;
    while (L.H - y0 > HAUTEUR_TUILE) {
      let coupe = 0;
      for (let y = y0 + HAUTEUR_TUILE; y > y0 + HAUTEUR_TUILE * 0.45; y -= 2) if (unie(y)) { coupe = y; break; }
      // Pas de ligne unie : on fait se chevaucher les morceaux.
      if (coupe) { tuiles.push([y0, coupe]); y0 = coupe; }
      else { tuiles.push([y0, y0 + HAUTEUR_TUILE]); y0 += HAUTEUR_TUILE - 300; }
    }
    tuiles.push([y0, L.H]);
    return tuiles;
  }

  function basVide(bmp) {
    const n = Math.min(24, bmp.height), c = document.createElement('canvas');
    c.width = bmp.width; c.height = n;
    c.getContext('2d', { willReadFrequently: true }).drawImage(bmp, 0, n - bmp.height);
    const L = lecteur(c), fond = L.px(L.W >> 1, n - 1);
    for (let y = 0; y < n; y += 3) if (L.part(0, y, L.W - 1, y, fond, 36) < 0.997) return false;
    return true;
  }

  // ---------- IA ----------
  const SCHEMA = {
    type: 'array',
    items: {
      type: 'object',
      properties: {
        morceau: { type: 'integer' },
        box_2d: { type: 'array', items: { type: 'integer' }, minItems: 4, maxItems: 4 },
        texte: { type: 'string' },
      },
      required: ['morceau', 'box_2d', 'texte'],
    },
  };

  let contexte = [];
  const modelesMorts = new Set();

  function consigne(n) {
    const titre = (document.querySelector('h1') || {}).textContent || document.title;
    return `Tu es traducteur professionnel de webtoons. Voici ${n} morceaux consécutifs du chapitre « ${titre.trim()} », numérotés de 0 à ${n - 1}, dans l'ordre de lecture.
Repère chaque bulle, cartouche ou pensée et traduis-la en ${LANGUE} naturel et oral.
Règles :
- une entrée par bulle, en regroupant toutes ses lignes ;
- "box_2d" = [ymin, xmin, ymax, xmax] de 0 à 1000 par rapport au morceau, serré autour du TEXTE d'origine et non de la bulle ;
- traductions concises, qui tiennent dans la bulle ;
- garde les noms propres, et le même tutoiement ou vouvoiement entre deux personnages ;
- ignore les onomatopées dessinées, les logos, les adresses de sites et les crédits ;
- si un morceau n'a pas de texte, ne renvoie rien pour lui.
Réponds uniquement par un tableau JSON d'objets {"morceau", "box_2d", "texte"}, ou [] s'il n'y a rien.` +
      (contexte.length ? `\nRépliques précédentes, pour la cohérence :\n${contexte.join('\n')}` : '');
  }

  function lireJSON(t) {
    const a = t.indexOf('['), b = t.lastIndexOf(']');
    if (a < 0 || b < a) throw new Error("Réponse illisible de l'IA");
    return JSON.parse(t.slice(a, b + 1));
  }

  async function demanderIA(tuiles) {
    const cle = GM_getValue('cle', '');
    const parts = [{ text: consigne(tuiles.length) }];
    tuiles.forEach((b64, i) => parts.push({ text: `Morceau ${i} :` }, { inlineData: { mimeType: 'image/jpeg', data: b64 } }));

    let derniere = 'Aucun modèle disponible', minute = false;
    for (const modele of [...MODELES]) {
      if (modelesMorts.has(modele)) continue;
      const nom = modele.replace('gemini-', '');
      const reflexion = { thinkingConfig: { thinkingLevel: REFLEXION[modele] } };
      // si Gemini refuse un réglage, on en retire un à la fois
      const configs = [
        { ...reflexion, responseMimeType: 'application/json', responseJsonSchema: SCHEMA },
        { ...reflexion, responseMimeType: 'application/json' },
        reflexion, {},
      ];
      for (let essai = 0; essai < 3; essai++) {
        const debut = Date.now();
        const chrono = setInterval(() => etat(`${nom}… ${Math.round((Date.now() - debut) / 1000)} s`), 1000);
        let r;
        try {
          r = await requete({
            method: 'POST', timeout: DELAI_IA,
            url: `https://generativelanguage.googleapis.com/v1beta/models/${modele}:generateContent`,
            headers: { 'Content-Type': 'application/json', 'x-goog-api-key': cle },
            data: JSON.stringify({ contents: [{ role: 'user', parts }], generationConfig: configs[0] }),
          });
        } catch (e) {
          // trop lent : modèle suivant, et celui-ci passe en dernier pour la suite
          derniere = `Gemini ${nom} : ${e.message.toLowerCase()}`;
          MODELES = MODELES.filter(m => m !== modele).concat(modele);
          break;
        } finally { clearInterval(chrono); }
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
          if (/per.?day|limit: 0\b/i.test(r.responseText)) { modelesMorts.add(modele); derniere = 'Quota gratuit du jour épuisé'; break; }
          minute = true; derniere = 'Limite Gemini par minute atteinte'; break;
        }
        await pause(3000 * (essai + 1)); // 500, 503…
      }
    }
    const e = new Error(derniere); e.attendre = minute; throw e;
  }

  // ---------- Écriture dans l'image ----------
  // Couleur de fond = couleur dominante juste autour du texte.
  function fondAutour(L, b) {
    const seaux = new Map(); let n = 0;
    const voir = (x, y) => {
      if (x < 0 || y < 0 || x >= L.W || y >= L.H) return;
      const c = L.px(x, y), k = c.map(v => v >> 4).join();
      const s = seaux.get(k) || { n: 0, c: [0, 0, 0] };
      s.n++; c.forEach((v, i) => { s.c[i] += v; }); seaux.set(k, s); n++;
    };
    for (const m of [3, 6]) {
      for (let x = b.x0 - m; x <= b.x1 + m; x += 2) { voir(x, b.y0 - m); voir(x, b.y1 + m); }
      for (let y = b.y0 - m; y <= b.y1 + m; y += 2) { voir(b.x0 - m, y); voir(b.x1 + m, y); }
    }
    let top = { n: 0, c: [255, 255, 255] };
    seaux.forEach(s => { if (s.n > top.n) top = s; });
    const c = top.n ? top.c.map(v => Math.round(v / top.n)) : top.c;
    return { c, uni: n > 0 && top.n / n > 0.6 };
  }

  // Pousse les quatre côtés de la zone tant que test(côté) l'autorise.
  function pousser(L, b, max, test) {
    const r = { ...b }, dep = { ...b };
    let bouge = true;
    while (bouge) {
      bouge = false;
      if (r.y0 > 1 && dep.y0 - r.y0 < max.y && test(r.x0, r.y0 - 1, r.x1, r.y0 - 1, r)) { r.y0--; bouge = true; }
      if (r.y1 < L.H - 2 && r.y1 - dep.y1 < max.y && test(r.x0, r.y1 + 1, r.x1, r.y1 + 1, r)) { r.y1++; bouge = true; }
      if (r.x0 > 1 && dep.x0 - r.x0 < max.x && test(r.x0 - 1, r.y0, r.x0 - 1, r.y1, r)) { r.x0--; bouge = true; }
      if (r.x1 < L.W - 2 && r.x1 - dep.x1 < max.x && test(r.x1 + 1, r.y0, r.x1 + 1, r.y1, r)) { r.x1++; bouge = true; }
    }
    return r;
  }

  const POLICE = t => `700 ${t}px "Comic Neue", "Comic Sans MS", "Noto Sans", Roboto, sans-serif`;

  function lignes(ctx, texte, larg) {
    const out = [];
    for (const para of texte.split(/\n+/)) {
      let l = '';
      for (const mot of para.trim().split(/ +/)) {
        const t = l ? l + ' ' + mot : mot;
        if (l && ctx.measureText(t).width > larg) { out.push(l); l = mot; } else l = t;
      }
      if (l) out.push(l);
    }
    return out;
  }

  function ecrire(cv, L, bulles) {
    const ctx = cv.getContext('2d');
    const zones = bulles.map(b => {
      const f = fondAutour(L, b);
      let efface, place;
      if (f.uni) {
        // 1. si le cadre de l'IA coupe des lettres, on l'agrandit jusqu'au blanc
        const marge = { x: Math.min(40, (b.x1 - b.x0) * 0.25), y: Math.min(40, (b.y1 - b.y0) * 0.35) };
        efface = pousser(L, b, marge, (x0, y0, x1, y1) => L.part(x0, y0, x1, y1, f.c, 60) < 0.995);
      }
      else {
        // texte posé sur le dessin : cartouche opaque, agrandi jusqu'à une taille lisible
        const mini = Math.round(cv.width / 36);
        efface = { x0: b.x0 - 10, y0: b.y0 - 10, x1: b.x1 + 10, y1: b.y1 + 10 };
        ctx.font = POLICE(mini);
        for (let k = 0; k < 12; k++) {
          const l = efface.x1 - efface.x0 - 12, ls = lignes(ctx, b.texte, l);
          if (ls.length * mini * 1.18 <= efface.y1 - efface.y0 - 8 && ls.every(t => ctx.measureText(t).width <= l)) break;
          efface = { x0: efface.x0 - 6, y0: efface.y0 - 4, x1: efface.x1 + 6, y1: efface.y1 + 4 };
        }
        efface.x0 = Math.max(0, efface.x0); efface.y0 = Math.max(0, efface.y0);
        efface.x1 = Math.min(L.W - 1, efface.x1); efface.y1 = Math.min(L.H - 1, efface.y1);
        place = { x0: efface.x0 + 6, y0: efface.y0 + 4, x1: efface.x1 - 6, y1: efface.y1 - 4 };
        return { b, f, efface, place };
      }
      return { b, f, efface, place: efface };
    });
    zones.forEach((z, i) => {
      if (!z.f.uni) return;
      // 2. le français est plus long : on prend la place libre dans la bulle
      const max = { x: (z.b.x1 - z.b.x0) * 0.3 + 10, y: (z.b.y1 - z.b.y0) * 0.4 + 14 };
      const libre = r => !zones.some((o, j) => j !== i && r.x0 - 6 < o.efface.x1 && r.x1 + 6 > o.efface.x0 && r.y0 - 6 < o.efface.y1 && r.y1 + 6 > o.efface.y0);
      z.place = pousser(L, z.efface, max, (x0, y0, x1, y1, r) => L.part(x0, y0, x1, y1, z.f.c, 60) > 0.995 && libre(r));
    });

    for (const { f, efface: e } of zones) {
      ctx.fillStyle = `rgb(${f.c.join()})`;
      const m = 1;
      ctx.beginPath();
      ctx.roundRect(e.x0 - m, e.y0 - m, e.x1 - e.x0 + 2 * m, e.y1 - e.y0 + 2 * m, f.uni ? 2 : 10);
      ctx.fill();
    }
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    for (const { b, f, place: p } of zones) {
      const w = p.x1 - p.x0, h = p.y1 - p.y0;
      let bas = 9, haut = Math.round(cv.width / 20), choix = null;
      while (bas <= haut) {
        const t = (bas + haut) >> 1;
        ctx.font = POLICE(t);
        const ls = lignes(ctx, b.texte, w);
        if (ls.length * t * 1.18 <= h && ls.every(l => ctx.measureText(l).width <= w)) { choix = { t, ls }; bas = t + 1; }
        else haut = t - 1;
      }
      if (!choix) { ctx.font = POLICE(9); choix = { t: 9, ls: lignes(ctx, b.texte, w) }; }
      ctx.font = POLICE(choix.t);
      const clair = f.c[0] * 0.3 + f.c[1] * 0.59 + f.c[2] * 0.11 > 128;
      ctx.fillStyle = clair ? '#111' : '#fff';
      const inter = choix.t * 1.18, cx = (p.x0 + p.x1) / 2;
      let y = (p.y0 + p.y1) / 2 - (choix.ls.length - 1) * inter / 2;
      for (const l of choix.ls) { ctx.fillText(l, cx, y); y += inter; }
    }
  }

  // ---------- Mémoire (évite de repayer un chapitre déjà lu) ----------
  const memoire = () => GM_getValue('m:' + location.pathname, {});
  function memoriser(cle, bulles) {
    const m = memoire(); m[cle] = bulles;
    GM_setValue('m:' + location.pathname, m);
    const idx = GM_getValue('index', []).filter(p => p !== location.pathname);
    idx.push(location.pathname);
    while (idx.length > CHAPITRES_EN_MEMOIRE) GM_setValue('m:' + idx.shift(), undefined);
    GM_setValue('index', idx);
  }

  // ---------- Traitement d'un lot ----------
  const versBlob = cv => new Promise((ok, ko) => cv.toBlob(b => (b ? ok(b) : ko(new Error('Image trop grande'))), 'image/jpeg', 0.92));
  const versB64 = cv => cv.toDataURL('image/jpeg', 0.75).split(',')[1];
  const toile = (w, h) => { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; };

  async function traiter(lot) {
    // Les images consécutives sont recollées : une bulle à cheval sur deux images redevient entière.
    const W = Math.min(LARGEUR_MAX, Math.max(...lot.map(p => p.bmp.width)));
    let y = 0;
    for (const p of lot) { p.y = y; p.h = Math.round(p.bmp.height * W / p.bmp.width); y += p.h; }
    const bande = toile(W, y), ctx = bande.getContext('2d', { willReadFrequently: true });
    for (const p of lot) ctx.drawImage(p.bmp, 0, p.y, W, p.h);
    const L = lecteur(bande);

    const cle = lot.map(p => p.url.split('/').pop()).join('|');
    let bulles = memoire()[cle], appel = false;
    if (!bulles) {
      appel = true;
      const tuiles = couper(L);
      const images = tuiles.map(([a, b]) => {
        const t = toile(W, b - a); t.getContext('2d').drawImage(bande, 0, a, W, b - a, 0, 0, W, b - a);
        return versB64(t);
      });
      const rep = await demanderIA(images);
      bulles = [];
      for (const r of rep) {
        const t = tuiles[r.morceau];
        if (!t || !Array.isArray(r.box_2d) || r.box_2d.length !== 4 || !String(r.texte || '').trim()) continue;
        const [y0, x0, y1, x1] = r.box_2d.map(v => Math.max(0, Math.min(1000, +v || 0)) / 1000), th = t[1] - t[0];
        const b = {
          x0: Math.round(x0 * (W - 1)), x1: Math.round(x1 * (W - 1)),
          y0: Math.round(t[0] + y0 * (th - 1)), y1: Math.round(t[0] + y1 * (th - 1)), texte: String(r.texte).trim(),
        };
        if (b.x1 - b.x0 < 8 || b.y1 - b.y0 < 8) continue;
        // doublon dû au chevauchement de deux morceaux
        const double = bulles.some(o => {
          const ix = Math.min(b.x1, o.x1) - Math.max(b.x0, o.x0), iy = Math.min(b.y1, o.y1) - Math.max(b.y0, o.y0);
          return ix > 0 && iy > 0 && ix * iy > 0.4 * Math.min((b.x1 - b.x0) * (b.y1 - b.y0), (o.x1 - o.x0) * (o.y1 - o.y0));
        });
        if (!double) bulles.push(b);
      }
      memoriser(cle, bulles);
    }
    contexte = contexte.concat(bulles.map(b => b.texte.replace(/\s+/g, ' '))).slice(-15);

    if (bulles.length) {
      ecrire(bande, L, bulles);
      for (const p of lot) {
        if (!bulles.some(b => b.y1 + 60 > p.y && b.y0 - 60 < p.y + p.h)) continue;
        const c = toile(W, p.h); c.getContext('2d').drawImage(bande, 0, p.y, W, p.h, 0, 0, W, p.h);
        p.fr = URL.createObjectURL(await versBlob(c));
      }
    }
    for (const p of lot) { p.bmp.close(); p.bmp = null; p.fini = true; afficher(p); }
    return appel;
  }

  // ---------- Boucle de lecture ----------
  let actif = false, vf = true, enCours = false;
  const pages = [];

  function afficher(p) {
    const src = vf && p.fr ? p.fr : p.url;
    if (!p.fini || p.img.src === src) return;
    ['srcset', 'data-src', 'data-lazy-src', 'data-original'].forEach(a => p.img.removeAttribute(a));
    p.img.src = src;
  }

  function recenser() {
    document.querySelectorAll(SELECTEUR).forEach(img => {
      if (!pages.some(p => p.img === img)) pages.push({ img, url: urlImage(img) });
    });
  }

  async function boucle() {
    if (enCours) return;
    enCours = true;
    let echecs = 0;
    while (actif) {
      recenser();
      const limite = innerHeight * (1 + AVANCE_ECRANS);
      const i = pages.findIndex(p => !p.fini && p.img.getBoundingClientRect().bottom > -innerHeight);
      const faites = pages.filter(p => p.fini).length;
      // reste des images plus haut (chapitre ouvert au milieu) : on attend que la lecture y revienne
      if (i < 0 && faites < pages.length) { etat(''); await pause(800); continue; }
      if (i < 0) { etat(faites ? 'Chapitre traduit' : 'Aucune image trouvée', faites ? 3000 : 6000); break; }
      if (pages[i].img.getBoundingClientRect().top > limite) { etat(''); await pause(500); continue; }

      etat(faites ? `Traduction… ${faites}/${pages.length}` : 'Traduction… (jusqu’à 1 min au début)');
      const lot = [];
      try {
        let h = 0;
        for (let k = i; k < pages.length && !pages[k].fini; k++) {
          const p = pages[k];
          try { p.bmp = p.bmp || await chargerImage(p.url); } catch (e) {
            if (lot.length) break;
            p.fini = true; throw e;
          }
          const hp = p.bmp.height * Math.min(LARGEUR_MAX, p.bmp.width) / p.bmp.width;
          const max = faites ? HAUTEUR_LOT : HAUTEUR_PREMIER;
          // on ne s'arrête qu'entre deux images dont le bord est vide, sinon une bulle serait coupée
          if (lot.length && h + hp > max && (h + hp > max * 2.5 || basVide(lot[lot.length - 1].bmp))) break;
          lot.push(p); h += hp;
        }
        const appel = await traiter(lot);
        echecs = 0;
        if (appel) await pause(PAUSE_MS);
      } catch (e) {
        console.warn('[Traducteur FR]', e);
        if (e.passer) { lot.forEach(p => { p.fini = true; }); etat(e.message + ', je continue', 3000); continue; }
        if (e.cle) { GM_setValue('cle', ''); arreter(e.message + '. Touche FR pour la ressaisir.'); break; }
        if (e.attendre && echecs < 4) { echecs++; etat('Limite Gemini, reprise dans 30 s…'); await pause(30000); continue; }
        if (++echecs >= 3 || e.fatal || /Quota/.test(e.message)) { arreter(e.message); break; }
        etat(e.message, 3000); await pause(3000);
      }
    }
    enCours = false;
  }

  // ---------- Bouton ----------
  ombre.innerHTML = `<style>
    :host{all:initial}
    *{box-sizing:border-box}
    #bas{position:fixed;right:12px;bottom:84px;z-index:2147483647;display:flex;align-items:center;gap:8px;font:600 14px system-ui,sans-serif}
    button{font:700 16px system-ui,sans-serif;color:#fff;background:#444;border:2px solid #fff}
    #fr{width:56px;height:56px;border-radius:50%;box-shadow:0 2px 8px #0008}
    #fr.on,#ok{background:#1f6feb}
    span{background:#111d;color:#fff;padding:8px 12px;border-radius:8px;max-width:60vw}
    span:empty{display:none}
    #cle{position:fixed;left:12px;right:12px;top:80px;z-index:2147483647;background:#fff;color:#111;padding:16px;border-radius:12px;box-shadow:0 4px 24px #000a;font:16px/1.4 system-ui,sans-serif}
    #cle[hidden]{display:none}
    input{width:100%;font:16px monospace;padding:12px;margin:12px 0;border:2px solid #888;border-radius:8px;background:#fff;color:#111}
    #cle button{padding:12px 18px;border-radius:8px;border:0;margin-right:8px}
    small{display:block;color:#666;margin-top:10px}
  </style>
  <div id="bas"><span></span><button id="fr">FR</button></div>
  <div id="cle" hidden><b>Colle ta clé Gemini ici</b>
    <input type="text" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="Clé de aistudio.google.com">
    <button id="ok">Enregistrer</button><button id="non">Annuler</button>
    <small>Elle reste dans Violentmonkey, sur ton téléphone. Version 1.2</small></div>`;
  const $ = q => ombre.querySelector(q);
  const bouton = $('#fr'), bulle = $('span'), panneau = $('#cle'), champ = $('input');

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
    if (!estChapitre) { etat('Clé enregistrée. Ouvre un chapitre pour traduire.', 6000); return; }
    actif = true; vf = true; GM_setValue('auto', true);
    peindre(); pages.forEach(afficher); boucle();
  }

  // 1er appui : traduire. Appuis suivants : basculer français / original.
  action = el => {
    if (!el) return;
    if (el.id === 'ok') { enregistrerCle(); return; }
    if (el.id === 'non') { panneau.hidden = true; return; }
    if (el !== bouton) { if (el === bulle) etat(''); return; }
    if (!actif) { demarrer(); return; }
    vf = !vf; peindre(); pages.forEach(afficher);
    etat(vf ? 'Français' : 'Original', 1500);
    if (vf) boucle();
  };

  GM_registerMenuCommand('Changer la clé Gemini', demanderCle);
  GM_registerMenuCommand('Arrêter la traduction automatique', () => arreter('Traduction arrêtée'));
  GM_registerMenuCommand('Retraduire ce chapitre', () => { GM_setValue('m:' + location.pathname, {}); location.reload(); });

  function installer() {
    document.body.appendChild(hote);
    if (estChapitre && GM_getValue('auto', false) && GM_getValue('cle', '')) demarrer();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', installer); else installer();
})();
