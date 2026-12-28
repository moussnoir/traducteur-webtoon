// ==UserScript==
// @name         Traducteur Webtoon FR
// @namespace    traducteur-webtoon-fr
// @version      1.4.0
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
  // Les plus rapides d'abord ; la valeur est le niveau de réflexion le plus bas accepté.
  const REFLEXION = { 'gemini-3.5-flash-lite': 'minimal', 'gemini-3.6-flash': 'minimal', 'gemini-3.1-flash-lite': 'minimal', 'gemini-3.8-flash': 'low' };
  let MODELES = Object.keys(REFLEXION);
  const DELAI_IA = 30000, DELAI_IMAGE = 25000;
  const HAUTEUR_PREMIER = 1800; // premier lot plus petit : résultat visible plus vite
  const HAUTEUR_LOT = 5000;   // hauteur max d'images envoyées par requête
  const HAUTEUR_TUILE = 1300; // hauteur max d'un morceau vu par l'IA
  const LARGEUR_MAX = 1000;
  const EN_PARALLELE = 3;     // groupes traduits en même temps
  const AVANCE_ECRANS = 12;   // écrans traduits en avance pendant la lecture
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
  const modelesMorts = new Set(), repos = new Map();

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
      if ((repos.get(modele) || 0) > Date.now()) { minute = true; derniere = 'Limite Gemini par minute atteinte'; continue; }
      const nom = modele.replace('gemini-', '');
      const reflexion = { thinkingConfig: { thinkingLevel: REFLEXION[modele] } };
      // si Gemini refuse un réglage, on en retire un à la fois
      const configs = [
        { ...reflexion, responseMimeType: 'application/json', responseJsonSchema: SCHEMA },
        { ...reflexion, responseMimeType: 'application/json' },
        reflexion, {},
      ];
      for (let essai = 0; essai < 3; essai++) {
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

  // ---------- Effacement et réécriture ----------
  // Comic Neue Bold, © The Comic Neue Project Authors, licence SIL Open Font 1.1
  const URL_POLICE = 'https://cdn.jsdelivr.net/npm/@fontsource/comic-neue@6.0.0/files/comic-neue-latin-700-normal.woff2';
  const POLICE = t => `700 ${t}px "Traducteur Comic", "Comic Neue", "Comic Sans MS", sans-serif`;
  let policePrete = null;
  function chargerPolice() {
    policePrete = policePrete || (async () => {
      try {
        const r = await requete({ method: 'GET', url: URL_POLICE, responseType: 'arraybuffer', timeout: 8000 });
        if (r.status !== 200) throw new Error('police ' + r.status);
        document.fonts.add(await new FontFace('Traducteur Comic', r.response, { weight: '700' }).load());
      } catch (e) { console.warn('[Traducteur FR] police', e); }
    })();
    return policePrete;
  }

  // Maximum glissant (rayon r) horizontal puis vertical ; sur -v on obtient le minimum.
  function dilater(src, w, h, r) {
    const a = new Float32Array(src.length), b = new Float32Array(src.length);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let m = -1e9; const fin = Math.min(w - 1, x + r);
      for (let k = Math.max(0, x - r); k <= fin; k++) { const v = src[y * w + k]; if (v > m) m = v; }
      a[y * w + x] = m;
    }
    for (let y = 0; y < h; y++) {
      const d = Math.max(0, y - r), f = Math.min(h - 1, y + r);
      for (let x = 0; x < w; x++) { let m = -1e9; for (let k = d; k <= f; k++) { const v = a[k * w + x]; if (v > m) m = v; } b[y * w + x] = m; }
    }
    return b;
  }
  const oppose = a => a.map(v => -v);

  // Traits fins (lettres et leur contour) : plus sombres ou plus clairs que leur voisinage.
  function traits(lum, w, h, r, sens) {
    const ferme = oppose(dilater(oppose(dilater(lum, w, h, r)), w, h, r));
    const ouvre = dilater(oppose(dilater(oppose(lum), w, h, r)), w, h, r);
    const m = new Uint8Array(w * h);
    for (let i = 0; i < m.length; i++) if ((sens <= 0 && ferme[i] - lum[i] > 34) || (sens >= 0 && lum[i] - ouvre[i] > 34)) m[i] = 1;
    return m;
  }

  function morceaux(m, w, h, lum) {
    const lab = new Int32Array(w * h), out = [], pile = new Int32Array(w * h);
    for (let s = 0; s < m.length; s++) {
      if (!m[s] || lab[s]) continue;
      const c = { id: out.length + 1, n: 0, s: 0, x0: w, y0: h, x1: 0, y1: 0 };
      let p = 0; pile[p++] = s; lab[s] = c.id;
      while (p) {
        const i = pile[--p], x = i % w, y = (i / w) | 0;
        c.n++; c.s += lum[i]; if (x < c.x0) c.x0 = x; if (x > c.x1) c.x1 = x; if (y < c.y0) c.y0 = y; if (y > c.y1) c.y1 = y;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const X = x + dx, Y = y + dy, j = Y * w + X;
          if (X >= 0 && Y >= 0 && X < w && Y < h && m[j] && !lab[j]) { lab[j] = c.id; pile[p++] = j; }
        }
      }
      out.push(c);
    }
    return { lab, out };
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
    for (let t = 0; t < 40; t++) for (const i of trous) for (let k = 0; k < 3; k++) {
      const j = i * 3 + k; rgb[j] = (rgb[j - 3] + rgb[j + 3] + rgb[j - w * 3] + rgb[j + w * 3]) / 4;
    }
    // Prolonge les traits du dessin à travers le trou quand les deux bords se ressemblent.
    const acc = new Float32Array(trous.length * 4), rang = new Map(trous.map((i, n) => [i, n]));
    const relier = (i0, i1, pas, n) => { // i0 et i1 : pixels sains de part et d'autre
      if (n > 90) return;
      let ecart = 0; for (let k = 0; k < 3; k++) ecart += Math.abs(rgb[i0 * 3 + k] - rgb[i1 * 3 + k]);
      const p = Math.exp(-ecart / 40) * 30 / (n + 5);
      for (let q = 1; q <= n; q++) {
        const o = rang.get(i0 + q * pas); if (o === undefined) continue;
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
    const w = X1 - X0, h = Y1 - Y0, rgb = new Float32Array(w * h * 3), lum = new Float32Array(w * h);
    const relire = () => {
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const s = ((y + Y0) * L.W + x + X0) * 4, i = y * w + x;
        rgb[i * 3] = L.d[s]; rgb[i * 3 + 1] = L.d[s + 1]; rgb[i * 3 + 2] = L.d[s + 2];
        lum[i] = L.d[s] * 0.3 + L.d[s + 1] * 0.59 + L.d[s + 2] * 0.11;
      }
    };
    relire();
    const boite = { x0: b.x0 - X0, y0: b.y0 - Y0, x1: b.x1 - X0, y1: b.y1 - Y0 };
    const dans = (c, m, z) => { const cx = (c.x0 + c.x1) / 2, cy = (c.y0 + c.y1) / 2; return cx > z.x0 - m && cx < z.x1 + m && cy > z.y0 - m && cy < z.y1 + m; };

    // fond uni dans le cadre ? alors on sait si les lettres sont plus claires (1) ou plus foncées (-1) ; 0 = dessin
    let sens = 0;
    {
      const hist = new Float32Array(32); let n = 0;
      for (let y = boite.y0; y < boite.y1; y++) for (let x = boite.x0; x < boite.x1; x++) { hist[lum[y * w + x] >> 3]++; n++; }
      let k = 0, best = 0;
      for (let i = 0; i < 32; i++) { const v = hist[i] + (hist[i - 1] || 0) + (hist[i + 1] || 0) + (hist[i - 2] || 0) + (hist[i + 2] || 0); if (v > best) { best = v; k = i; } }
      if (best > n * 0.5) {
        let plus = 0, moins = 0;
        for (let i = 0; i < 32; i++) { if (i > k + 5) plus += hist[i]; if (i < k - 5) moins += hist[i]; }
        if (plus > moins * 3) sens = 1; else if (moins > plus * 3) sens = -1;
      }
    }
    let seg, pris, hl;
    for (const r of [9, 20]) { // 2e passe pour les très grosses lettres
      seg = morceaux(traits(lum, w, h, r, sens), w, h, lum);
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

    const ids = new Set(pris.map(c => c.id)), m = new Float32Array(w * h);
    // lettres collées à un trait du dessin : on n'efface que la partie dans le cadre
    const dedans = new Map();
    const mg = sens ? 3 : Math.max(6, Math.min(14, bh * 0.3)); // sur un dessin, marge plus large
    const bx0 = Math.round(Math.max(0, boite.x0 - mg)), bx1 = Math.round(Math.min(w - 1, boite.x1 + mg)), by0 = Math.round(Math.max(0, boite.y0 - mg)), by1 = Math.round(Math.min(h - 1, boite.y1 + mg));
    for (let y = by0; y <= by1; y++) for (let x = bx0; x <= bx1; x++) { const id = seg.lab[y * w + x]; if (id && !ids.has(id)) dedans.set(id, (dedans.get(id) || 0) + 1); }
    const partiel = new Set([...dedans].filter(([id, n]) => n > seg.out[id - 1].n * 0.25).map(e => e[0]));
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

    // texte clair ou foncé ? le coeur des lettres comparé à leur bord
    const gros = dilater(m, w, h, 1); let co = 0, cn = 0, bo = 0, bn = 0;
    for (let i = 0; i < m.length; i++) { if (gros[i] && !m[i]) { bo += lum[i]; bn++; } }
    const coeur = oppose(dilater(oppose(m), w, h, 1));
    for (let i = 0; i < m.length; i++) if (coeur[i]) { co += lum[i]; cn++; }
    const bord = bn ? bo / bn : 255;
    const clair = sens ? sens > 0 : cn > 20 ? co / cn > bord : bord < 128;

    const masque = Uint8Array.from(dilater(m, w, h, sens ? 4 : 3));
    reconstruire(rgb, masque, w, h);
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
      const contour = z.surDessin || choix.deborde || (z.clair ? z.fond > 110 : z.fond < 150);
      const inter = choix.t * 1.12, x = z.X0 + z.cx;
      let y = z.Y0 + z.cy - (choix.ls.length - 1) * inter / 2;
      for (const l of choix.ls) {
        if (contour) { ctx.strokeStyle = z.clair ? '#111' : '#fff'; ctx.lineWidth = Math.max(3, choix.t * 0.24); ctx.strokeText(l, x, y); }
        ctx.fillStyle = z.clair ? '#fff' : '#111'; ctx.fillText(l, x, y); y += inter;
      }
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
    let bulles = memoire()[cle];
    if (!bulles) {
      const vide = ([a, b]) => { const c = L.px(W >> 1, a); for (let k = a; k < b; k += 5) if (L.part(0, k, W - 1, k, c, 30) < 0.995) return false; return true; };
      const tuiles = couper(L).filter(t => !vide(t)); // inutile d'envoyer du blanc
      const images = tuiles.map(([a, b]) => {
        const t = toile(W, b - a); t.getContext('2d').drawImage(bande, 0, a, W, b - a, 0, 0, W, b - a);
        return versB64(t);
      });
      const rep = images.length ? await demanderIA(images) : [];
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
      await chargerPolice();
      ecrire(bande, L, bulles);
      for (const p of lot) {
        if (!bulles.some(b => b.y1 + 60 > p.y && b.y0 - 60 < p.y + p.h)) continue;
        const c = toile(W, p.h); c.getContext('2d').drawImage(bande, 0, p.y, W, p.h, 0, 0, W, p.h);
        p.fr = URL.createObjectURL(await versBlob(c));
      }
    }
    for (const p of lot) { p.bmp.close(); p.bmp = p.charge = null; p.fini = true; afficher(p); }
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

  const precharger = p => {
    if (!p.charge) { p.charge = chargerImage(p.url); p.charge.catch(() => {}); }
    return p.charge;
  };

  // Réunit les images suivantes en un groupe, sans couper de bulle entre deux groupes.
  async function preparerLot(i) {
    const max = pages.some(p => p.pris) ? HAUTEUR_LOT : HAUTEUR_PREMIER, lot = [];
    let h = 0;
    for (let k = i; k < pages.length && !pages[k].pris; k++) {
      const p = pages[k];
      try { p.bmp = await precharger(p); } catch (e) {
        p.charge = null;
        if (lot.length) break;
        p.rates = (p.rates || 0) + 1;
        if (p.rates > 2) p.pris = p.fini = true; // image cassée : on la laisse telle quelle
        throw e;
      }
      const hp = p.bmp.height * Math.min(LARGEUR_MAX, p.bmp.width) / p.bmp.width;
      if (lot.length && h + hp > max && (h + hp > max * 2.5 || basVide(lot[lot.length - 1].bmp))) break;
      lot.push(p); h += hp;
    }
    return lot;
  }

  async function boucle() {
    if (enCours) return;
    enCours = true;
    let echecs = 0, vols = 0, simultanes = EN_PARALLELE, reprise = 0, note = '', noteFin = 0;
    const debut = Date.now();
    const noter = t => { note = t; noteFin = Date.now() + 4000; };
    const lancer = lot => {
      vols++;
      lot.forEach(p => { p.pris = true; });
      traiter(lot).then(() => { echecs = 0; if (simultanes < EN_PARALLELE && Date.now() > reprise + 60000) simultanes++; }, e => {
        console.warn('[Traducteur FR]', e);
        if (e.passer) { lot.forEach(p => { p.fini = true; }); noter(e.message + ', je continue'); return; }
        lot.forEach(p => { p.pris = false; });
        if (e.cle) { GM_setValue('cle', ''); arreter(e.message + '. Touche FR pour la ressaisir.'); return; }
        echecs++;
        if (e.fatal || /Quota/.test(e.message) || echecs > 8) { arreter(e.message); return; }
        if (e.attendre) { simultanes = 1; reprise = Date.now() + 20000; noter('Limite Gemini, reprise dans 20 s'); } else { reprise = Date.now() + 2000; noter(e.message); }
      }).finally(() => { vols--; });
    };

    while (actif) {
      recenser();
      const limite = innerHeight * (1 + AVANCE_ECRANS), pos = pages.map(p => p.img.getBoundingClientRect());
      const faites = pages.filter(p => p.fini).length;
      const i = pages.findIndex((p, k) => !p.pris && pos[k].bottom > -innerHeight);
      if (pages.length && faites === pages.length) { etat('Chapitre traduit', 3000); break; }
      if (!pages.length && Date.now() - debut > 8000) { etat('Aucune image trouvée', 6000); break; }

      const visible = pages.some((p, k) => !p.fini && pos[k].bottom > 0 && pos[k].top < innerHeight * 2);
      etat(Date.now() < noteFin ? note : vols && visible ? `Traduction… ${faites}/${pages.length}` : '');

      if (i < 0 || pos[i].top > limite || vols >= simultanes || Date.now() < reprise) { await pause(200); continue; }
      for (let k = i, n = 0; k < pages.length && n < 6; k++, n++) if (!pages[k].pris) precharger(pages[k]);
      try { lancer(await preparerLot(i)); } catch (e) {
        noter(e.message); await pause(1500);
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
    <small>Elle reste dans Violentmonkey, sur ton téléphone. Version 1.4</small></div>`;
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
