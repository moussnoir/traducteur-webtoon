// ==UserScript==
// @name         Traducteur Webtoon FR
// @namespace    traducteur-webtoon-fr
// @version      3.1.0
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
  // Niveau de réflexion le plus bas accepté par chaque modèle.
  const REFLEXION = { 'gemini-3.6-flash': 'minimal', 'gemini-3.5-flash-lite': 'minimal', 'gemini-3.1-flash-lite': 'minimal', 'gemini-3.8-flash': 'low' };
  // Lire les bulles : le plus rapide d'abord. Traduire : le meilleur compromis d'abord.
  const MODELES = {
    lire: ['gemini-3.5-flash-lite', 'gemini-3.6-flash', 'gemini-3.1-flash-lite', 'gemini-3.8-flash'],
    traduire: ['gemini-3.6-flash', 'gemini-3.8-flash', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'],
  };
  const DELAI = { lire: 30000, traduire: 60000 }, DELAI_IMAGE = 25000;
  const HAUTEUR_LOT = 3500;   // hauteur d'images analysée d'un coup
  const LARGEUR_MAX = 1000;
  const EN_PARALLELE = 4;     // demandes à Gemini en même temps
  const REPLIQUES_LOT = 40;   // répliques par demande de traduction
  const CHAPITRES_EN_MEMOIRE = 60;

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
  const modelesMorts = new Set(), repos = new Map();

  const consigneLire = (a, b) => `Cette planche contient des extraits de webtoon numérotés de ${a} à ${b} (numéro rouge au-dessus de chaque extrait).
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
    const a = demanderIA(usage, parts, champ), premier = MODELES[usage].find(m => !modelesMorts.has(m));
    const r = await Promise.race([a.then(v => ({ v })), pause(usage === 'lire' ? 9000 : 13000)]);
    if (r) return r.v;
    try { return await Promise.any([a, demanderIA(usage, parts, champ, premier)]); } catch (e) { throw (e.errors || [e])[0]; }
  }

  async function demanderIA(usage, parts, champ, sauf) {
    const cle = GM_getValue('cle', '');
    let derniere = 'Aucun modèle disponible', minute = false;
    for (const modele of [...MODELES[usage]]) {
      if (modelesMorts.has(modele) || modele === sauf) continue;
      if ((repos.get(modele) || 0) > Date.now()) { minute = true; derniere = 'Limite Gemini par minute atteinte'; continue; }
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
          if (/per.?day|limit: 0\b/i.test(r.responseText)) { modelesMorts.add(modele); derniere = 'Quota gratuit du jour épuisé'; break; }
          repos.set(modele, Date.now() + 30000); minute = true; derniere = 'Limite Gemini par minute atteinte'; break;
        }
        await pause(3000 * (essai + 1)); // 500, 503…
      }
    }
    const e = new Error(derniere); e.attendre = minute; throw e;
  }

  // Comic Neue Bold, © The Comic Neue Project Authors, licence SIL Open Font 1.1
  const URL_POLICE = 'https://cdn.jsdelivr.net/npm/@fontsource/comic-neue@6.0.0/files/comic-neue-latin-700-normal.woff2';
  // ---------- Atelier : tous les calculs sur les images ----------
  // Fonction autonome : elle tourne dans plusieurs « ouvriers » en parallèle, ou à défaut dans la page.
  function creerAtelier(LARGEUR_MAX) {
  const toile = (w, h) => {
    if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
    const c = document.createElement('canvas'); c.width = w; c.height = h; return c;
  };
  const enJpeg = (c, q) => (c.convertToBlob ? c.convertToBlob({ type: 'image/jpeg', quality: q }) : new Promise((ok, ko) => c.toBlob(b => (b ? ok(b) : ko(new Error('Image trop grande'))), 'image/jpeg', q)));
  const POLICE = t => `700 ${t}px "Traducteur Comic", "Comic Neue", "Comic Sans MS", sans-serif`;

  function lecteur(cv) {
    const { width: W, height: H } = cv;
    const img = cv.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H), d = img.data;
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
    return { W, H, d, img, px, proche, part };
  }

  function basVide(bmp) {
    const n = Math.min(24, bmp.height), c = toile(bmp.width, n);
    c.getContext('2d', { willReadFrequently: true }).drawImage(bmp, 0, n - bmp.height);
    const L = lecteur(c), fond = L.px(L.W >> 1, n - 1);
    for (let y = 0; y < n; y += 3) if (L.part(0, y, L.W - 1, y, fond, 36) < 0.997) return false;
    return true;
  }

  // Maximum glissant de rayon r, en temps constant par pixel (van Herk), pixels 0-255.
  function dilater(src, w, h, r) {
    const k = 2 * r + 1, tmp = new Uint8Array(w * h), out = new Uint8Array(w * h);
    const L = w + 2 * r, a = new Uint8Array(L), g = new Uint8Array(L), d = new Uint8Array(L);
    for (let y = 0, o = 0; y < h; y++, o += w) {
      for (let x = 0; x < w; x++) a[x + r] = src[o + x];
      for (let deb = 0; deb < L; deb += k) {
        const fin = Math.min(L, deb + k);
        let m = 0; for (let i = deb; i < fin; i++) { const v = a[i]; if (v > m) m = v; g[i] = m; }
        m = 0; for (let i = fin - 1; i >= deb; i--) { const v = a[i]; if (v > m) m = v; d[i] = m; }
      }
      for (let x = 0; x < w; x++) { const p = d[x], q = g[x + 2 * r]; tmp[o + x] = p > q ? p : q; }
    }
    // vertical, ligne par ligne pour rester rapide en mémoire
    const M = h + 2 * r, G = new Uint8Array(w * k), D = new Uint8Array(w * k);
    for (let deb = 0; deb < M && deb < h; deb += k) {
      const fin = Math.min(M, deb + k), d2 = deb + k, f2 = Math.min(M, d2 + k);
      for (let i = fin - 1; i >= deb; i--) {
        const q = (i - deb) * w, p = q + w, o = (i - r) * w, reel = i >= r && i < h + r, bas = i === fin - 1;
        if (reel) { if (bas) for (let x = 0; x < w; x++) D[q + x] = tmp[o + x]; else for (let x = 0; x < w; x++) { const v = tmp[o + x], z = D[p + x]; D[q + x] = z > v ? z : v; } }
        else if (bas) D.fill(0, q, q + w); else D.copyWithin(q, p, p + w);
      }
      for (let i = d2; i < f2; i++) {
        const q = (i - d2) * w, p = q - w, o = (i - r) * w, reel = i >= r && i < h + r, haut = i === d2;
        if (reel) { if (haut) for (let x = 0; x < w; x++) G[q + x] = tmp[o + x]; else for (let x = 0; x < w; x++) { const v = tmp[o + x], z = G[p + x]; G[q + x] = z > v ? z : v; } }
        else if (haut) G.fill(0, q, q + w); else G.copyWithin(q, p, p + w);
      }
      for (let i = deb; i < fin && i < h; i++) {
        const qd = (i - deb) * w, qg = (i + 2 * r - d2) * w, o = i * w;
        if (i === deb) for (let x = 0; x < w; x++) out[o + x] = D[qd + x];
        else for (let x = 0; x < w; x++) { const p = D[qd + x], q = G[qg + x]; out[o + x] = p > q ? p : q; }
      }
    }
    return out;
  }
  const inverser = a => { const o = new Uint8Array(a.length); for (let i = 0; i < a.length; i++) o[i] = 255 - a[i]; return o; };
  // Relief des traits fins : écart entre chaque pixel et son voisinage, foncés (-1) ou clairs (1).
  function saillie(lum, w, h, r, sens) {
    const a = sens < 0 ? lum : inverser(lum), f = dilater(inverser(dilater(a, w, h, r)), w, h, r);
    for (let i = 0; i < f.length; i++) f[i] = 255 - f[i] - a[i];
    return f;
  }

  // Groupes de pixels qui se touchent.
  let tLab = new Int32Array(0), tPile = new Int32Array(0);
  function morceaux(m, w, h, lum) {
    if (tLab.length < w * h) { tLab = new Int32Array(w * h); tPile = new Int32Array(w * h); } else tLab.fill(0, 0, w * h);
    const lab = tLab, out = [], pile = tPile;
    for (let s = 0, S = w * h; s < S; s++) {
      if (m[s] === 0 || lab[s] !== 0) continue;
      const id = out.length + 1;
      let n = 0, som = 0, x0 = w, y0 = h, x1 = 0, y1 = 0, p = 0; pile[p++] = s; lab[s] = id;
      while (p > 0) {
        const i = pile[--p], y = (i / w) | 0, x = i - y * w;
        n++; som += lum[i]; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
        const g = x > 0 ? -1 : 0, d = x < w - 1 ? 1 : 0;
        for (let dy = y > 0 ? -w : 0, f = y < h - 1 ? w : 0; dy <= f; dy += w) for (let dx = g; dx <= d; dx++) {
          const j = i + dy + dx; if (m[j] !== 0 && lab[j] === 0) { lab[j] = id; pile[p++] = j; }
        }
      }
      out.push({ id, n, s: som, x0, y0, x1, y1 });
    }
    return { lab, out };
  }

  function mediane(t) { if (!t.length) return 0; const s = [...t].sort((a, b) => a - b); return s[s.length >> 1]; }

  // Renvoie les blocs de texte de la bande : { x0, y0, x1, y1, sens (-1 foncé, 1 clair), uni, hl }
  function reperer(d, W, H) {
    const ech = W / 720, lum = new Uint8Array(W * H);
    for (let i = 0, j = 0; i < lum.length; i++, j += 4) lum[i] = (d[j] * 77 + d[j + 1] * 151 + d[j + 2] * 28) >> 8;
    const r = Math.round(9 * ech), blocs = [];
    for (const sens of [-1, 1]) {
      // relief = écart entre un pixel et son voisinage lissé : fort sur les traits fins
      const relief = saillie(lum, W, H, r, sens);
      // seuil bas pour les textes fins, seuil haut pour détacher les lettres d'un décor chargé
      for (const seuil of [45, 95]) {
      const m = new Uint8Array(W * H);
      for (let i = 0; i < m.length; i++) if (relief[i] > seuil) m[i] = 1;
      const { out } = morceaux(m, W, H, lum);
      const c = out.filter(c => {
        c.h = c.y1 - c.y0 + 1; c.w = c.x1 - c.x0 + 1; c.g = c.s / c.n;
        return c.h >= 7 * ech && c.h <= 64 * ech && c.w <= 90 * ech && c.w >= 2 && c.n >= 10 * ech && c.n > c.w * c.h * 0.12;
      }).sort((p, q) => p.x0 - q.x0);
      // lettres -> lignes
      const pere = c.map((_, i) => i), rac = i => { while (pere[i] !== i) i = pere[i] = pere[pere[i]]; return i; };
      const parY = new Map(), cas = 64;
      c.forEach((p, i) => { for (let y = p.y0 / cas | 0; y <= (p.y1 / cas | 0); y++) { if (!parY.has(y)) parY.set(y, []); parY.get(y).push(i); } });
      for (const liste of parY.values()) for (let u = 0; u < liste.length; u++) for (let v = u + 1; v < liste.length; v++) {
        const p = c[liste[u]], q = c[liste[v]], hm = Math.max(p.h, q.h), hn = Math.min(p.h, q.h);
        const dx = Math.max(p.x0, q.x0) - Math.min(p.x1, q.x1);
        if (q.x0 - p.x0 > 160 * ech) break;
        if (dx > hm * 1.1 || hm > hn * 2.3 || Math.abs(p.g - q.g) > 55) continue;
        if (Math.min(p.y1, q.y1) - Math.max(p.y0, q.y0) < hn * 0.55) continue;
        pere[rac(liste[u])] = rac(liste[v]);
      }
      const groupes = new Map();
      c.forEach((p, i) => { const k = rac(i); if (!groupes.has(k)) groupes.set(k, []); groupes.get(k).push(p); });
      const lignes = [...groupes.values()].map(g => ({
        c: g, x0: Math.min(...g.map(p => p.x0)), y0: Math.min(...g.map(p => p.y0)), x1: Math.max(...g.map(p => p.x1)), y1: Math.max(...g.map(p => p.y1)), h: mediane(g.map(p => p.h)),
      })).filter(l => l.y1 - l.y0 < l.h * 2.6);
      // lignes -> blocs
      lignes.sort((p, q) => p.y0 - q.y0);
      const pl = lignes.map((_, i) => i), rl = i => { while (pl[i] !== i) i = pl[i]; return i; };
      for (let u = 0; u < lignes.length; u++) for (let v = u + 1; v < lignes.length; v++) {
        const p = lignes[u], q = lignes[v], hm = Math.max(p.h, q.h);
        if (q.y0 - p.y1 > 80 * ech) break;
        if (q.y0 - p.y1 > hm * 1.25 || hm > Math.min(p.h, q.h) * 1.7) continue;
        const rec = Math.min(p.x1, q.x1) - Math.max(p.x0, q.x0);
        if (rec < Math.min(p.x1 - p.x0, q.x1 - q.x0) * 0.5) continue;
        pl[rl(u)] = rl(v);
      }
      const gb = new Map();
      lignes.forEach((l, i) => { const k = rl(i); if (!gb.has(k)) gb.set(k, []); gb.get(k).push(l); });
      for (const ls of gb.values()) {
        const cs = ls.flatMap(l => l.c), b = { sens, x0: Math.min(...ls.map(l => l.x0)), y0: Math.min(...ls.map(l => l.y0)), x1: Math.max(...ls.map(l => l.x1)), y1: Math.max(...ls.map(l => l.y1)) };
        const hs = cs.map(p => p.h); b.hl = mediane(hs.filter(v => v > mediane(hs) * 0.6)); b.n = cs.length;
        if (cs.length < 3 || b.x1 - b.x0 < b.hl * 1.3) continue;
        // fond : pixels du cadre élargi qui ne sont pas des lettres
        const p = Math.round(b.hl * 0.6), hist = new Uint32Array(256); let nf = 0;
        const ax = Math.max(0, b.x0 - p), bx = Math.min(W - 1, b.x1 + p), ay = Math.max(0, b.y0 - p), by = Math.min(H - 1, b.y1 + p);
        const pasF = Math.max(2, Math.round(Math.sqrt((bx - ax) * (by - ay) / 5000)));
        for (let y = ay; y <= by; y += pasF) for (let x = ax; x <= bx; x += pasF) { const i = y * W + x; if (relief[i] < 12) { hist[lum[i]]++; nf++; } }
        let med = 0; for (let t = 0; med < 255; med++) { t += hist[med]; if (t * 2 >= nf) break; }
        let pres = 0; for (let v = Math.max(0, med - 21); v <= Math.min(255, med + 21); v++) pres += hist[v];
        b.fond = med; b.lisse = nf ? pres / nf : 0;
        b.gris = cs.reduce((t, q) => t + q.g, 0) / cs.length;
        b.uni = b.lisse > 0.8;
        const grandes = cs.filter(q => q.h > b.hl * 0.6);
        const ecartH = Math.sqrt(grandes.reduce((t, q) => t + (q.h - b.hl) ** 2, 0) / grandes.length) / b.hl;
        const align = mediane(ls.map(l => { const g = l.c.filter(q => q.h > b.hl * 0.6), bas = mediane(g.map(q => q.y1)); return g.length ? g.filter(q => Math.abs(q.y1 - bas) < b.hl * 0.22).length / g.length : 0; }));
        b.ecartH = ecartH; b.align = align;
        b.plein = cs.reduce((t, q) => t + q.w * q.h, 0) / ((b.x1 - b.x0 + 1) * (b.y1 - b.y0 + 1));
        if ((b.gris - med) * sens < (b.uni ? 85 : 45) || b.plein < (cs.length >= 12 && align > 0.9 ? 0.18 : 0.28)) continue;
        const ok = b.uni ? grandes.length >= 2 && ecartH < 0.45 : grandes.length >= 5 && ecartH < 0.33 && align > 0.55 && ls.some(l => l.x1 - l.x0 > b.hl * 2.5);
        if (ok) blocs.push(b);
      }
      }
    }
    // un trait du dessin peut couper une ligne en deux : on recolle les morceaux
    for (let u = 0; u < blocs.length; u++) for (let v = blocs.length - 1; v > u; v--) {
      const p = blocs[u], q = blocs[v];
      if (p.sens !== q.sens || (p.uni && q.uni) || Math.min(p.align, q.align) < 0.9 || Math.max(p.ecartH, q.ecartH) > 0.25 || Math.abs(p.gris - q.gris) > 25 || Math.abs((p.y1 - p.y0) - (q.y1 - q.y0)) > p.hl * 0.8 || Math.max(p.hl, q.hl) > Math.min(p.hl, q.hl) * 1.5) continue;
      const gap = Math.max(p.x0, q.x0) - Math.min(p.x1, q.x1), rec = Math.min(p.y1, q.y1) - Math.max(p.y0, q.y0);
      if (gap > p.hl * 5 || rec < Math.min(p.y1 - p.y0, q.y1 - q.y0) * 0.6) continue;
      Object.assign(p, { x0: Math.min(p.x0, q.x0), y0: Math.min(p.y0, q.y0), x1: Math.max(p.x1, q.x1), y1: Math.max(p.y1, q.y1), n: p.n + q.n, uni: false, hl: Math.max(p.hl, q.hl) });
      blocs.splice(v, 1);
    }
    // même texte vu clair ET foncé (lettre + contour) : on garde le coeur des lettres
    const garde = blocs.filter(b => !blocs.some(o => {
      if (o === b) return false;
      const ix = Math.min(b.x1, o.x1) - Math.max(b.x0, o.x0), iy = Math.min(b.y1, o.y1) - Math.max(b.y0, o.y0);
      if (ix <= 0 || iy <= 0) return false;
      const sb = (b.x1 - b.x0) * (b.y1 - b.y0), so = (o.x1 - o.x0) * (o.y1 - o.y0);
      if (ix * iy < Math.min(sb, so) * 0.5) return false;
      const note = z => Math.min(z.n, 40) * (z.uni ? 2 : 1) * (1.2 - z.ecartH) * z.align * Math.min(1, Math.abs(z.gris - z.fond) / 90);
      const nb = note(b), no = note(o);
      return no > nb || (no === nb && blocs.indexOf(o) < blocs.indexOf(b));
    }));
    return garde.sort((p, q) => p.y0 - q.y0);
  }

  // Traits fins (lettres et leur contour) : plus sombres ou plus clairs que leur voisinage.
  function traits(lum, w, h, r, sens, seuil = 34) {
    const m = new Uint8Array(w * h);
    for (const s of sens ? [sens] : [-1, 1]) { const f = saillie(lum, w, h, r, s); for (let i = 0; i < m.length; i++) if (f[i] > seuil) m[i] = 1; }
    return m;
  }

  // Reconstruit les pixels masqués à partir de ce qui les entoure (du flou vers le net).
  function reconstruire(rgb, masque, w, h) {
    const fait = (src, ok, W, H) => {
      if (W < 2 || H < 2) return src;
      const w2 = (W + 1) >> 1, h2 = (H + 1) >> 1, s2 = new Float32Array(w2 * h2 * 3), k2 = new Uint8Array(w2 * h2);
      let trou = false;
      for (let y = 0; y < h2; y++) for (let x = 0; x < w2; x++) {
        let n = 0, r = 0, g = 0, b = 0;
        for (let dy = 0; dy < 2; dy++) for (let dx = 0; dx < 2; dx++) {
          const X = 2 * x + dx, Y = 2 * y + dy; if (X >= W || Y >= H) continue;
          const i = Y * W + X; if (ok[i]) { n++; r += src[i * 3]; g += src[i * 3 + 1]; b += src[i * 3 + 2]; }
        }
        const j = y * w2 + x;
        if (n) { k2[j] = 1; s2[j * 3] = r / n; s2[j * 3 + 1] = g / n; s2[j * 3 + 2] = b / n; } else trou = true;
      }
      if (trou) fait(s2, k2, w2, h2);
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const i = y * W + x; if (ok[i]) continue;
        const fx = Math.max(0, Math.min(w2 - 1, (x - 0.5) / 2)), fy = Math.max(0, Math.min(h2 - 1, (y - 0.5) / 2));
        const x0 = fx | 0, y0 = fy | 0, x1 = Math.min(w2 - 1, x0 + 1), y1 = Math.min(h2 - 1, y0 + 1), a = fx - x0, c = fy - y0;
        for (let k = 0; k < 3; k++) {
          src[i * 3 + k] = (s2[(y0 * w2 + x0) * 3 + k] * (1 - a) + s2[(y0 * w2 + x1) * 3 + k] * a) * (1 - c) +
            (s2[(y1 * w2 + x0) * 3 + k] * (1 - a) + s2[(y1 * w2 + x1) * 3 + k] * a) * c;
        }
      }
      return src;
    };
    fait(rgb, masque.map(v => (v ? 0 : 1)), w, h);
    const trous = [];
    for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) if (masque[y * w + x]) trous.push(y * w + x);
    for (let t = 0; t < 24; t++) for (const i of trous) for (let k = 0; k < 3; k++) {
      const j = i * 3 + k; rgb[j] = (rgb[j - 3] + rgb[j + 3] + rgb[j - w * 3] + rgb[j + w * 3]) / 4;
    }
    // Prolonge les traits du dessin à travers le trou quand les deux bords se ressemblent.
    const acc = new Float32Array(trous.length * 4), rang = new Int32Array(w * h).fill(-1);
    trous.forEach((i, n) => { rang[i] = n; });
    const relier = (i0, i1, pas, n) => { // i0 et i1 : pixels sains de part et d'autre
      if (n > 90) return;
      let ecart = 0; for (let k = 0; k < 3; k++) ecart += Math.abs(rgb[i0 * 3 + k] - rgb[i1 * 3 + k]);
      const p = Math.exp(-ecart / 40) * 30 / (n + 5);
      for (let q = 1; q <= n; q++) {
        const o = rang[i0 + q * pas]; if (o < 0) continue;
        const f = q / (n + 1); acc[o * 4 + 3] += p;
        for (let k = 0; k < 3; k++) acc[o * 4 + k] += p * (rgb[i0 * 3 + k] * (1 - f) + rgb[i1 * 3 + k] * f);
      }
    };
    const pentes = [[1, 0], [0, 1], [1, 1], [-1, 1]];
    for (const [dx, dy] of pentes) for (const i of trous) {
      const x = i % w, y = (i / w) | 0;
      if (masque[(y - dy) * w + x - dx]) continue; // seulement le début de chaque segment
      let n = 0, X = x, Y = y;
      while (X >= 0 && Y >= 0 && X < w && Y < h && masque[Y * w + X] && n < 91) { X += dx; Y += dy; n++; }
      if (X < 0 || Y < 0 || X >= w || Y >= h || n > 90) continue;
      relier((y - dy) * w + x - dx, Y * w + X, dy * w + dx, n);
    }
    trous.forEach((i, o) => { const p = acc[o * 4 + 3]; for (let k = 0; k < 3; k++) rgb[i * 3 + k] = (rgb[i * 3 + k] * 0.4 + acc[o * 4 + k]) / (0.4 + p); });
    for (let t = 0; t < 2; t++) for (const i of trous) for (let k = 0; k < 3; k++) {
      const j = i * 3 + k; rgb[j] = rgb[j] * 0.5 + (rgb[j - 3] + rgb[j + 3] + rgb[j - w * 3] + rgb[j + w * 3]) / 8;
    }
  }

  // Trouve les lettres d'une bulle, les efface et renvoie la place disponible pour le français.
  function effacer(L, b, autres) {
    const bw = b.x1 - b.x0, bh = b.y1 - b.y0;
    const mx = Math.round(Math.max(60, bw * 0.6)), my = Math.round(Math.max(60, bh * 0.8));
    const X0 = Math.max(0, b.x0 - mx), Y0 = Math.max(0, b.y0 - my), X1 = Math.min(L.W, b.x1 + mx), Y1 = Math.min(L.H, b.y1 + my);
    const w = X1 - X0, h = Y1 - Y0, rgb = new Float32Array(w * h * 3), lum = new Uint8Array(w * h);
    const relire = () => {
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const s = ((y + Y0) * L.W + x + X0) * 4, i = y * w + x;
        rgb[i * 3] = L.d[s]; rgb[i * 3 + 1] = L.d[s + 1]; rgb[i * 3 + 2] = L.d[s + 2];
        lum[i] = (L.d[s] * 77 + L.d[s + 1] * 151 + L.d[s + 2] * 28) >> 8;
      }
    };
    relire();
    const boite = { x0: b.x0 - X0, y0: b.y0 - Y0, x1: b.x1 - X0, y1: b.y1 - Y0 };
    const dans = (c, m, z) => { const cx = (c.x0 + c.x1) / 2, cy = (c.y0 + c.y1) / 2; return cx > z.x0 - m && cx < z.x1 + m && cy > z.y0 - m && cy < z.y1 + m; };

    const sens = b.lisse > 0.93 ? b.sens : 0; // 0 = texte posé sur le dessin
    let seg, pris, hl;
    for (const r of [9, 20]) { // 2e passe pour les très grosses lettres
      seg = morceaux(traits(lum, w, h, r, b.sens, sens ? 34 : 55), w, h, lum);
      const lettre = c => c.y1 - c.y0 < bh * 1.3 + 8 && c.x1 - c.x0 < Math.max(bw * 1.1, 60) && c.x0 > 0 && c.y0 > 0 && c.x1 < w - 1 && c.y1 < h - 1;
      pris = seg.out.filter(c => lettre(c) && dans(c, 4, boite));
      const hs = pris.filter(c => c.n > 12).map(c => c.y1 - c.y0 + 1).sort((p, q) => p - q);
      hl = hs.length ? hs[Math.floor(hs.length * 0.75)] : 0;
      if (hl) {
        // le cadre de l'IA est approximatif : on suit les lettres voisines de même taille
        const gris = pris.reduce((t, c) => t + c.s, 0) / pris.reduce((t, c) => t + c.n, 0);
        const reste = new Set(seg.out.filter(c => lettre(c) && Math.abs(c.s / c.n - gris) < 45 && !pris.includes(c) && c.y1 - c.y0 < hl * 1.7 && dans(c, Math.max(45, hl * 3), boite) &&
          !autres.some(o => dans(c, 2, { x0: o.x0 - X0, y0: o.y0 - Y0, x1: o.x1 - X0, y1: o.y1 - Y0 }))));
        let ajout = true;
        while (ajout) {
          ajout = false;
          for (const c of reste) if (pris.some(p => c.x0 - p.x1 < hl * 1.1 && p.x0 - c.x1 < hl * 1.1 && c.y0 - p.y1 < hl * 1.1 && p.y0 - c.y1 < hl * 1.1)) { pris.push(c); reste.delete(c); ajout = true; }
        }
      }
      if (pris.reduce((t, c) => t + c.n, 0) > bw * bh * 0.05) break;
    }

    const ids = new Set(pris.map(c => c.id)), m = new Uint8Array(w * h);
    // lettres collées à un trait du dessin : on n'efface que la partie dans le cadre
    const dedans = new Map();
    const mg = sens ? 3 : Math.max(6, Math.min(14, bh * 0.3)); // sur un dessin, marge plus large
    const bx0 = Math.round(Math.max(0, boite.x0 - mg)), bx1 = Math.round(Math.min(w - 1, boite.x1 + mg)), by0 = Math.round(Math.max(0, boite.y0 - mg)), by1 = Math.round(Math.min(h - 1, boite.y1 + mg));
    for (let y = by0; y <= by1; y++) for (let x = bx0; x <= bx1; x++) { const id = seg.lab[y * w + x]; if (id && !ids.has(id)) dedans.set(id, (dedans.get(id) || 0) + 1); }
    const partiel = new Set([...dedans].filter(([id, n]) => !sens || n > seg.out[id - 1].n * 0.25).map(e => e[0]));
    let ex0 = w, ey0 = h, ex1 = 0, ey1 = 0, tot = 0;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x, id = seg.lab[i]; if (!id) continue;
      if (!ids.has(id) && !(partiel.has(id) && x >= bx0 && x <= bx1 && y >= by0 && y <= by1)) continue;
      m[i] = 1; tot++; if (x < ex0) ex0 = x; if (x > ex1) ex1 = x; if (y < ey0) ey0 = y; if (y > ey1) ey1 = y;
    }
    if (!tot) { // rien trouvé : on efface tout le cadre
      ex0 = bx0; ex1 = bx1; ey0 = by0; ey1 = by1; hl = hl || Math.min(24, bh * 0.6);
      for (let y = by0; y <= by1; y++) m.fill(1, y * w + bx0, y * w + bx1 + 1);
    }

    const clair = b.sens > 0;
    if (b.hl) hl = b.hl;

    const masque = dilater(m, w, h, sens ? 4 : 5);
    { // on ne reconstruit que le rectangle utile
      let ax = w, ay = h, bx = 0, by = 0;
      for (let y = 0, i = 0; y < h; y++) for (let x = 0; x < w; x++, i++) if (masque[i]) { if (x < ax) ax = x; if (x > bx) bx = x; if (y < ay) ay = y; if (y > by) by = y; }
      ax = Math.max(0, ax - 12); ay = Math.max(0, ay - 12); bx = Math.min(w - 1, bx + 12); by = Math.min(h - 1, by + 12);
      const w2 = bx - ax + 1, h2 = by - ay + 1;
      if (w2 > 2 && h2 > 2) {
        const c2 = new Float32Array(w2 * h2 * 3), m2 = new Uint8Array(w2 * h2);
        for (let y = 0; y < h2; y++) { const o = (y + ay) * w + ax; c2.set(rgb.subarray(o * 3, (o + w2) * 3), y * w2 * 3); m2.set(masque.subarray(o, o + w2), y * w2); }
        reconstruire(c2, m2, w2, h2);
        for (let y = 0; y < h2; y++) rgb.set(c2.subarray(y * w2 * 3, (y + 1) * w2 * 3), ((y + ay) * w + ax) * 3);
      }
    }
    for (let i = 0; i < masque.length; i++) if (masque[i]) {
      const s = (((i / w) | 0) + Y0) * L.W * 4 + (i % w + X0) * 4;
      L.d[s] = rgb[i * 3]; L.d[s + 1] = rgb[i * 3 + 1]; L.d[s + 2] = rgb[i * 3 + 2];
    }
    relire();

    // place libre : depuis le centre du texte, on avance jusqu'au premier trait rencontré
    let cx = Math.round((ex0 + ex1) / 2), cy = Math.round((ey0 + ey1) / 2);
    const mur = (x, y) => { const i = y * w + x; return x < 4 || y < 4 || x > w - 5 || y > h - 5 || Math.abs(lum[i + 3] - lum[i - 3]) > 30 || Math.abs(lum[i + 3 * w] - lum[i - 3 * w]) > 30; };
    const occupe = (x, y) => autres.some(o => x + X0 > o.x0 - 8 && x + X0 < o.x1 + 8 && y + Y0 > o.y0 - 8 && y + Y0 < o.y1 + 8);
    let traitsDessin = 0;
    for (let y = ey0; y <= ey1; y += 2) for (let x = ex0; x <= ex1; x += 2) if (mur(x, y)) traitsDessin++;
    const surDessin = !sens && (tot === 0 || traitsDessin * 4 > (ex1 - ex0 + 1) * (ey1 - ey0 + 1) * 0.01);
    if (!surDessin) { // vraie bulle fermée : on se recentre dedans
      const bute = (dx, dy) => { let x = cx, y = cy, n = 0; while (!mur(x, y) && !occupe(x, y)) { x += dx; y += dy; n++; } return x < 5 || y < 5 || x > w - 6 || y > h - 6 || occupe(x, y) ? -1 : n; };
      const g = bute(-1, 0), d = bute(1, 0);
      if (g > 0 && d > 0 && Math.abs(d - g) / 2 < Math.max(30, hl * 2)) cx += Math.round((d - g) / 2);
      const a = bute(0, -1), c = bute(0, 1);
      if (a > 0 && c > 0 && Math.abs(c - a) / 2 < hl * 1.5) cy += Math.round((c - a) / 2);
    }
    const demi = new Float32Array(h);
    const mini = (ex1 - ex0) / 2;
    const remplir = sens => {
      for (let y = cy + (sens > 0 ? 0 : -1); y >= 0 && y < h; y += sens) {
        const texte = y >= ey0 && y <= ey1;
        if (!texte && (mur(cx, y) || occupe(cx, y))) break;
        let g = cx, d = cx;
        while (g > 0 && !mur(g, y) && !occupe(g, y)) g--;
        while (d < w - 1 && !mur(d, y) && !occupe(d, y)) d++;
        let v = Math.min(cx - g, d - cx) - 16;
        if (texte && surDessin) v = Math.max(v, mini);
        demi[y] = Math.max(texte ? Math.min(mini, 40) : 0, v);
      }
    };
    remplir(1); remplir(-1);
    let fond = 0, fnb = 0;
    for (let y = ey0; y <= ey1; y += 3) for (let x = ex0; x <= ex1; x += 3) { fond += lum[y * w + x]; fnb++; }
    return { b, sens, X0, Y0, w, h, cx, cy, demi, hl, clair, surDessin, fond: fond / fnb, larg: ex1 - ex0 };
  }

  // Équilibre les lignes : on resserre tant que le nombre de lignes ne change pas (évite un mot seul à la fin).
  function equilibrer(ctx, mots, z, t, ls) {
    if (ls.length < 2) return ls;
    let bas = Math.max(...mots.map(m => ctx.measureText(m).width)) / 2, haut = Math.max(...ls.map(l => ctx.measureText(l).width)) / 2 + 1, mieux = ls;
    for (let k = 0; k < 9; k++) {
      const c = (bas + haut) / 2, e = composer(ctx, mots, { ...z, demi: z.demi.map(v => Math.min(v, c)) }, t);
      if (e && e.length <= ls.length) { mieux = e; haut = c; } else bas = c;
    }
    return mieux;
  }

  // Répartit les mots en n lignes qui suivent la forme de la bulle.
  function composer(ctx, mots, z, t) {
    const inter = t * 1.12;
    for (let n = 1; n <= mots.length && n <= 14; n++) {
      const haut = z.cy - n * inter / 2, out = []; let k = 0, bon = true;
      for (let l = 0; l < n && bon; l++) {
        const a = Math.round(haut + l * inter), b = Math.round(haut + (l + 1) * inter);
        if (a < 0 || b >= z.h) { bon = false; break; }
        let demi = 1e9; for (let y = a; y <= b; y++) demi = Math.min(demi, z.demi[y]);
        let ligne = '';
        while (k < mots.length) {
          const e = ligne ? ligne + ' ' + mots[k] : mots[k];
          if (ctx.measureText(e).width > demi * 2) break;
          ligne = e; k++;
        }
        if (!ligne) bon = k >= mots.length; else out.push(ligne);
      }
      if (bon && k >= mots.length) return out;
    }
    return null;
  }

  function ecrire(cv, L, bulles) {
    const ctx = cv.getContext('2d');
    const zones = bulles.map(b => effacer(L, b, bulles.filter(o => o !== b)));
    ctx.putImageData(L.img, 0, 0);
    // des bulles au texte de taille proche reçoivent exactement la même taille
    const tailles = zones.filter(z => z.hl > 4).map(z => z.hl).sort((a, b) => a - b), med = tailles[tailles.length >> 1] || 0;
    zones.forEach(z => { if (med && Math.abs(z.hl / med - 1) < 0.35) z.hl = med; });
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.lineJoin = 'round';
    for (const z of zones) {
      // espace insécable avant ! ? : pour ne jamais les isoler sur une ligne
      const mots = z.b.texte.toLocaleUpperCase('fr').replace(/\s+([!?:;»])/g, '\u00a0$1').replace(/«\s+/g, '«\u00a0').split(/[ \n\t]+/).filter(Boolean);
      const base = Math.max(cv.width / 26, Math.min(cv.width / 9, z.hl * 1.45));
      let choix = null, t = Math.round(base * 1.1);
      for (; t >= 11 && !choix; t--) { ctx.font = POLICE(t); const ls = composer(ctx, mots, z, t); if (ls) choix = { t, ls }; }
      if (!choix || choix.t < cv.width / (z.surDessin || !z.sens ? 34 : 50)) {
        // pas assez de place : on élargit autour du texte d'origine
        t = Math.round(z.surDessin ? cv.width / 28 : cv.width / 32); ctx.font = POLICE(t);
        const large = Math.max(z.larg / 2, t * 4.5, ...mots.map(m => ctx.measureText(m).width / 2 + 2));
        for (let f = 1; f < 2.4; f += 0.1) {
          const zl = { ...z, demi: z.demi.map(v => Math.max(v, Math.min(large * f, z.cx - 3, z.w - z.cx - 3))) };
          const ls = composer(ctx, mots, zl, t);
          if (ls && (f > 2.2 || ls.length * t * 1.12 < Math.max(z.b.y1 - z.b.y0, t * 3.5) * 1.35)) { if (!choix || choix.t < t) choix = { t, ls, z: zl, deborde: true }; break; }
        }
      }
      if (choix) { ctx.font = POLICE(choix.t); choix.ls = equilibrer(ctx, mots, choix.z || z, choix.t, choix.ls); }
      if (!choix) { ctx.font = POLICE(11); choix = { t: 11, ls: [mots.join(' ')] }; }
      ctx.font = POLICE(choix.t);
      const contour = z.surDessin || z.b.lisse < 0.65 || choix.deborde || (z.clair ? z.fond > 110 : z.fond < 150);
      const inter = choix.t * 1.12, x = z.X0 + z.cx;
      let y = z.Y0 + z.cy - (choix.ls.length - 1) * inter / 2;
      for (const l of choix.ls) {
        if (contour) { ctx.strokeStyle = z.clair ? '#111' : '#fff'; ctx.lineWidth = Math.max(3, choix.t * 0.24); ctx.strokeText(l, x, y); }
        ctx.fillStyle = z.clair ? '#fff' : '#111'; ctx.fillText(l, x, y); y += inter;
      }
    }
  }

  // Recolle des images consécutives : une bulle à cheval sur deux images redevient entière.
  async function recoller(blobs) {
    const bmps = await Promise.all(blobs.map(b => createImageBitmap(b)));
    const W = Math.min(LARGEUR_MAX, Math.max(...bmps.map(b => b.width))), zones = [];
    let y = 0;
    for (const b of bmps) { const h = Math.round(b.height * W / b.width); zones.push({ y, h }); y += h; }
    const bande = toile(W, y), ctx = bande.getContext('2d', { willReadFrequently: true });
    bmps.forEach((b, i) => { ctx.drawImage(b, 0, zones[i].y, W, zones[i].h); b.close(); });
    return { bande, zones, W };
  }

  return {
    async police(tampon) {
      const f = typeof document === 'undefined' ? self.fonts : document.fonts;
      f.add(await new FontFace('Traducteur Comic', tampon, { weight: '700' }).load());
    },
    async mesurer(blob) {
      const b = await createImageBitmap(blob), r = { h: b.height * Math.min(LARGEUR_MAX, b.width) / b.width, vide: basVide(b) };
      b.close(); return r;
    },
    // trouve les textes et découpe un extrait de chacun
    async analyser(blobs) {
      const { bande } = await recoller(blobs), L = lecteur(bande), blocs = reperer(L.d, L.W, L.H), out = [];
      for (const b of blocs) {
        const m = Math.round(b.hl * 0.9 + 4), x0 = Math.max(0, b.x0 - m), y0 = Math.max(0, b.y0 - m);
        const w = Math.min(L.W, b.x1 + m) - x0, h = Math.min(L.H, b.y1 + m) - y0;
        out.push({ bulle: { x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1, sens: b.sens, lisse: +b.lisse.toFixed(3), hl: b.hl, lettres: b.n }, extrait: await createImageBitmap(bande, x0, y0, w, h) });
      }
      return out;
    },
    // efface, réécrit et rend une image finie par page (null si rien n'a changé)
    async rendre(blobs, bulles) {
      const { bande, zones, W } = await recoller(blobs), out = [];
      ecrire(bande, lecteur(bande), bulles);
      for (const z of zones) {
        if (!bulles.some(b => b.y1 + 60 > z.y && b.y0 - 60 < z.y + z.h)) { out.push(null); continue; }
        const c = toile(W, z.h); c.getContext('2d').drawImage(bande, 0, z.y, W, z.h, 0, 0, W, z.h);
        out.push(await enJpeg(c, 0.9));
      }
      return out;
    },
  };
  }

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
        if (e.cle || e.fatal || e.passer || /Quota/.test(e.message) || essai >= 5) throw e;
        if (e.attendre) dire('Limite Gemini, reprise dans 15 s');
        await pause(e.attendre ? 15000 : 1500 * (essai + 1));
      }
    }
  }

  // Une seule scène refusée ne doit pas bloquer le reste : on coupe en deux jusqu'à l'isoler.
  async function traduireLignes(ctx, lignes, tour = 0) {
    if (!lignes.length) return [];
    const { titre, script, deja, avant, dire, continuer } = ctx;
    try {
      const rep = await insister(() => demanderVite('traduire', [{ text: consigneTraduire(titre, script, lignes, deja(), avant) }], 'fr'), dire, continuer);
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
  async function preparerChapitre({ chemin, titre, res, dire, continuer, garder, surLot = () => {}, temps = {} }) {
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
      const ctx = { titre, script: script(), avant, dire, continuer, deja: () => [...fr].filter(e => e[1]).slice(-25).map(e => ({ n: e[0], fr: e[1] })) };
      traductions.push(traduireLignes(ctx, lignes).then(rep => {
        rep.forEach(r => fr.set(r.n, String(r.fr || '').trim()));
        lignes.forEach(l => { if (!fr.has(l.n)) fr.set(l.n, ''); });
        livrer();
      }).catch(echouer));
    };

    // Dès qu'un passage est lu, il part en traduction avec tout ce qui a déjà été lu comme contexte.
    const avancerTraduction = () => {
      let fin = lancees; while (vo.has(fin + 1)) fin++;
      const pret = script().filter(l => l.n > lancees && l.n <= fin);
      if (!toutLu && pret.length < (traductions.length ? REPLIQUES_LOT * 0.6 : 5)) return;
      lancees = fin;
      const k = Math.ceil(pret.length / REPLIQUES_LOT), t = Math.ceil(pret.length / k);
      for (let i = 0; i < pret.length; i += t) traduire(pret.slice(i, i + t));
    };

    const lire = async (b64, a, b) => {
      try {
        const rep = await insister(() => demanderVite('lire', [{ text: consigneLire(a, b) }, { inlineData: { mimeType: 'image/jpeg', data: b64 } }], 'vo'), dire, continuer);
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
    const planche = classeur((b64, a, b) => lectures.push(lire(b64, a, b)));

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
          if (!garder) for (let j = 0; j < nb; j++) res.oublier(de + j);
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
    planche.fermer();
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
    if (total > 5 && ![...fr.values()].some(Boolean)) { const e = new Error('Gemini refuse ce chapitre'); e.fatal = true; throw e; }

    const fin = [...fr].sort((a, b) => a[0] - b[0]).map(e => e[1]).filter(Boolean).slice(-15);
    if (fin.length) GM_setValue('s:' + serie, fin);
    const donnees = { v: 3, pages: res.n, lots: lots.map(l => ({ de: l.de, nb: l.nb, bulles: finales(l) })) };
    memoriser(chemin, donnees);
    return donnees;
  }

  // ---------- Lecture à l'écran ----------
  let actif = false, vf = true, enCours = false, suivantLance = false;
  let pages = [];

  function afficher(p) {
    const src = vf && p.fr ? p.fr : p.url;
    if (!p.fr || p.img.src === src) return;
    ['srcset', 'data-src', 'data-lazy-src', 'data-original'].forEach(a => p.img.removeAttribute(a));
    p.img.src = src;
  }

  // Met en page les groupes prêts, en commençant par ce que tu es en train de regarder.
  function metteurEnPage(res) {
    const reste = []; let vols = 0, faits = 0, total = 0, fini = null, ferme = false;
    const dist = l => { const r = pages[l.de].img.getBoundingClientRect(), f = pages[l.de + l.nb - 1].img.getBoundingClientRect(); return f.bottom < 0 ? 1e6 - f.bottom : Math.max(0, r.top); };
    const suite = () => {
      if (ferme && !vols && (!reste.length || !actif)) { if (fini) fini(); return; }
      while (reste.length && vols < equipe.nb && actif) {
        let k = 0, best = Infinity;
        reste.forEach((l, i) => { const d = dist(l); if (d < best) { best = d; k = i; } });
        const l = reste.splice(k, 1)[0]; vols++;
        (async () => {
          const ids = [...Array(l.nb).keys()].map(j => l.de + j);
          const images = await equipe.faire('rendre', [await Promise.all(ids.map(res.blob)), l.bulles], true);
          images.forEach((b, j) => { if (b) { const p = pages[ids[j]]; p.fr = URL.createObjectURL(b); afficher(p); } res.oublier(ids[j]); });
        })().catch(e => console.warn('[Traducteur FR] mise en page', e)).then(() => { vols--; faits++; suite(); });
      }
    };
    return {
      ajouter(l) { if (!l.bulles.length || pages[l.de].fr) return; total++; reste.push(l); suite(); },
      terminer: () => new Promise(ok => { ferme = true; fini = ok; suite(); }),
      etat: () => `${faits}/${total}`,
    };
  }

  const titreDe = doc => ((doc.querySelector('h1') || {}).textContent || doc.title || '').replace(/\s+/g, ' ').trim();

  async function lancer() {
    if (enCours) return;
    enCours = true;
    const debut = performance.now(), temps = {};
    try {
      const imgs = [...document.querySelectorAll(SELECTEUR)];
      if (!pages.length) pages = imgs.map(img => ({ img, url: urlImage(img) }));
      if (!pages.length) { etat('Aucune image trouvée sur cette page', 6000); return; }
      const res = reserve(pages.map(p => p.url)), page = metteurEnPage(res);
      const donnees = memoire(location.pathname);
      if (donnees && donnees.pages === pages.length) {
        etat('Mise en page…');
        await equipe.preparer(); donnees.lots.forEach(page.ajouter);
      } else {
        etat('Lecture du chapitre…');
        await preparerChapitre({ chemin: location.pathname, titre: titreDe(document), res, dire: etat, continuer: () => actif, garder: true, surLot: page.ajouter, temps });
        etat('Mise en page…');
      }
      await page.terminer();
      if (!actif) return;
      const s = Math.round((performance.now() - debut) / 1000);
      etat(`Chapitre prêt en ${s} s` + (temps.traduction ? ` (repérage ${Math.round(temps.reperage)}, lecture ${Math.round(temps.lecture)}, traduction ${Math.round(temps.traduction)})` : ''), 12000);
      surveillerSuite();
    } catch (e) {
      if (e instanceof Arret) return;
      console.warn('[Traducteur FR]', e);
      if (e.cle) { GM_setValue('cle', ''); arreter(e.message + '. Touche FR pour la ressaisir.'); } else arreter(e.message + '. Touche FR pour réessayer.');
    } finally { enCours = false; }
  }

  // Quand tu as lu le tiers du chapitre, le suivant se prépare en arrière-plan.
  function surveillerSuite() {
    if (suivantLance) return;
    const lien = document.querySelector('a.navi-change-chapter-btn-next, a[class*="btn-next"]');
    if (!lien || !lien.href || !/^\/manga\/[^/]+\/[^/]+/.test(cheminDe(lien.href)) || new URL(lien.href).host !== location.host) return;
    const guetter = async () => {
      const repere = pages[Math.floor(pages.length / 3)].img.getBoundingClientRect();
      if (suivantLance || !actif || repere.top > innerHeight) return;
      suivantLance = true; removeEventListener('scroll', guetter);
      const chemin = cheminDe(lien.href);
      if (memoire(chemin)) return;
      try {
        const r = await requete({ method: 'GET', url: lien.href, timeout: DELAI_IMAGE });
        if (r.status !== 200) return;
        const doc = new DOMParser().parseFromString(r.responseText, 'text/html');
        const urls = [...doc.querySelectorAll(SELECTEUR)].map(urlImage);
        if (!urls.length) return;
        await preparerChapitre({ chemin, titre: titreDe(doc), res: reserve(urls), dire: () => {}, continuer: () => actif, garder: false });
        etat('Chapitre suivant prêt', 4000);
      } catch (e) { console.warn('[Traducteur FR] chapitre suivant', e); }
    };
    addEventListener('scroll', guetter, { passive: true }); guetter();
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
    <small>Elle reste dans Violentmonkey, sur ton téléphone. Version 3.1</small></div>`;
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
    peindre(); pages.forEach(afficher); lancer();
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
    if (vf) lancer();
  };

  GM_registerMenuCommand('Changer la clé Gemini', demanderCle);
  GM_registerMenuCommand('Arrêter la traduction automatique', () => arreter('Traduction arrêtée'));
  GM_registerMenuCommand('Retraduire ce chapitre', () => { GM_setValue('m:' + location.pathname, undefined); location.reload(); });

  function installer() {
    document.body.appendChild(hote);
    if (estChapitre && GM_getValue('auto', false) && GM_getValue('cle', '')) demarrer();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', installer); else installer();
})();
