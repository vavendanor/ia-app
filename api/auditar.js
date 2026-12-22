// Función serverless (Vercel): audita un sitio web.
// 1) Mide con PageSpeed Insights (Lighthouse)  2) Lee el HTML  3) Gemini analiza y propone mejoras.
// Variables de entorno: GEMINI_API_KEY (obligatoria), PAGESPEED_API_KEY (recomendada),
// GEMINI_MODEL (opcional), MAX_POR_DIA (por defecto 2), LEAD_WEBHOOK_URL (opcional),
// SUPABASE_URL y SUPABASE_SERVICE_KEY (límite real de 2 cada 24 h), ORIGENES_PERMITIDOS (opcional).

const dns = require('dns').promises;
const net = require('net');

const deps = { lookup: (h) => dns.lookup(h, { all: true }) }; // se puede reemplazar en pruebas
const MODELOS = [process.env.GEMINI_MODEL, 'gemini-3.5-flash-lite', 'gemini-3.6-flash', 'gemini-2.5-flash'].filter(Boolean);
const almacen = require('./_lib/almacen');
const MAX_POR_DIA = almacen.MAX_POR_DIA;
const ORIGENES = (process.env.ORIGENES_PERMITIDOS || 'https://mindtechanalytics.com,https://www.mindtechanalytics.com').split(',').map(x => x.trim()).filter(Boolean);

const CATALOGO = [
  { id: 'landing', nombre: 'Landing Page Pro' },
  { id: 'sitio', nombre: 'Sitio Web Corporativo' },
  { id: 'tienda', nombre: 'Tienda Online' },
  { id: 'seo', nombre: 'SEO Mensual' },
  { id: 'ads', nombre: 'Gestión de Ads (Google + Meta)' },
  { id: 'chatbot', nombre: 'Chatbot IA para WhatsApp' },
  { id: 'auto', nombre: 'Automatización de procesos' },
  { id: 'mant', nombre: 'Mantención y soporte web' },
];

// ---------- Seguridad: solo sitios públicos ----------
function ipPrivada(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const l = ip.toLowerCase();
  return l === '::1' || l === '::' || l.startsWith('fc') || l.startsWith('fd') || l.startsWith('fe80') || l.startsWith('::ffff:');
}
async function verificarPublico(u) {
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error('La dirección debe empezar con http:// o https://');
  const h = u.hostname;
  if (!h.includes('.') && !net.isIP(h)) throw new Error('Escribe la dirección completa de tu sitio, por ejemplo https://tuempresa.cl');
  if (u.port && !['80', '443'].includes(u.port)) throw new Error('Solo se pueden auditar sitios públicos en el puerto estándar.');
  if (net.isIP(h) && ipPrivada(h)) throw new Error('Esa dirección no es un sitio público.');
  const addrs = await deps.lookup(h).catch(() => { throw new Error('No encontramos ese sitio. Revisa que la dirección esté bien escrita.'); });
  if (!addrs.length || addrs.some(a => ipPrivada(a.address))) throw new Error('Esa dirección no es un sitio público.');
}
function normalizarUrl(txt) {
  let s = String(txt || '').trim();
  if (!s) throw new Error('Escribe la dirección de tu sitio web.');
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
  try { return new URL(s); } catch { throw new Error('La dirección del sitio no es válida.'); }
}

// ---------- Descargar HTML ----------
async function descargarHtml(url) {
  let actual = new URL(url.href);
  for (let i = 0; i < 5; i++) {
    await verificarPublico(actual);
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 9000);
    let r;
    try {
      r = await fetch(actual.href, { redirect: 'manual', signal: ctl.signal, headers: { 'User-Agent': 'Mozilla/5.0 (compatible; MindtechAuditBot/1.0; +https://mindtechanalytics.com)', 'Accept': 'text/html,application/xhtml+xml', 'Accept-Language': 'es-CL,es;q=0.9' } });
    } finally { clearTimeout(t); }
    if (r.status >= 300 && r.status < 400 && r.headers.get('location')) { actual = new URL(r.headers.get('location'), actual); continue; }
    const tipo = r.headers.get('content-type') || '';
    let html = '';
    if (r.body && r.body.getReader) {
      const reader = r.body.getReader(); const dec = new TextDecoder(); let total = 0;
      while (total < 1500000) { const { done, value } = await reader.read(); if (done) break; total += value.length; html += dec.decode(value, { stream: true }); }
      try { reader.cancel(); } catch {}
    } else html = (await r.text()).slice(0, 1500000);
    return { status: r.status, tipo, html, urlFinal: actual.href, https: actual.protocol === 'https:' };
  }
  throw new Error('El sitio redirige demasiadas veces.');
}

// ---------- Analizar HTML (sin librerías) ----------
const limpiar = s => (s || '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
const meta = (html, re) => { const m = html.match(re); return m ? limpiar(m[1]) : ''; };
function analizarHtml(html, base) {
  const sinScripts = html.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ');
  const cuerpo = (sinScripts.match(/<body[\s\S]*<\/body>/i) || [sinScripts])[0];
  const texto = limpiar(cuerpo);
  const hs = tag => [...cuerpo.matchAll(new RegExp('<' + tag + '[^>]*>([\\s\\S]*?)</' + tag + '>', 'gi'))].map(m => limpiar(m[1])).filter(Boolean);
  const imgs = [...html.matchAll(/<img\b[^>]*>/gi)].map(m => m[0]);
  const sinAlt = imgs.filter(i => !/\balt\s*=\s*["'][^"']+["']/i.test(i)).length;
  const enlaces = [...html.matchAll(/<a\b[^>]*href\s*=\s*["']([^"']+)["']/gi)].map(m => m[1]);
  let internos = 0, externos = 0;
  for (const h of enlaces) { try { const u = new URL(h, base); if (u.hostname === new URL(base).hostname) internos++; else if (/^https?:/.test(u.protocol)) externos++; } catch {} }
  const lower = html.toLowerCase();
  return {
    titulo: meta(html, /<title[^>]*>([\s\S]*?)<\/title>/i),
    descripcion: meta(html, /<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["']/i) || meta(html, /<meta[^>]+content=["']([^"']*)["'][^>]+name=["']description["']/i),
    idioma: meta(html, /<html[^>]+lang=["']([^"']+)["']/i),
    viewport: /<meta[^>]+name=["']viewport["']/i.test(html),
    canonical: /<link[^>]+rel=["']canonical["']/i.test(html),
    noindex: /<meta[^>]+name=["']robots["'][^>]+content=["'][^"']*noindex/i.test(html),
    og: { titulo: /property=["']og:title["']/i.test(html), imagen: /property=["']og:image["']/i.test(html) },
    datos_estructurados: /application\/ld\+json/i.test(html),
    h1: hs('h1').slice(0, 3), h2: hs('h2').slice(0, 8), h3: hs('h3').length,
    imagenes: imgs.length, imagenes_sin_alt: sinAlt,
    enlaces_internos: internos, enlaces_externos: externos,
    palabras: texto ? texto.split(' ').length : 0,
    contacto: { whatsapp: /wa\.me|api\.whatsapp\.com|whatsapp/i.test(html), telefono: /href=["']tel:/i.test(html), correo: /href=["']mailto:/i.test(html), formulario: /<form\b/i.test(html) },
    posible_sitio_dinamico: texto.length < 400 && /id=["'](root|app|__next|__nuxt)["']/.test(lower),
    muestra_texto: texto.slice(0, 2200),
  };
}

// ---------- PageSpeed Insights ----------
async function pagespeed(url) {
  const p = new URLSearchParams({ url, strategy: 'mobile', locale: 'es' });
  ['performance', 'seo', 'accessibility', 'best-practices'].forEach(c => p.append('category', c));
  if (process.env.PAGESPEED_API_KEY) p.set('key', process.env.PAGESPEED_API_KEY);
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 48000);
  try {
    const r = await fetch('https://www.googleapis.com/pagespeedonline/v5/runPagespeed?' + p, { signal: ctl.signal });
    if (!r.ok) throw new Error('PageSpeed ' + r.status);
    const j = await r.json();
    const L = j.lighthouseResult || {};
    const cat = k => (L.categories && L.categories[k] && L.categories[k].score != null) ? Math.round(L.categories[k].score * 100) : null;
    const a = L.audits || {};
    const val = k => (a[k] && a[k].displayValue) || null;
    const fallas = Object.values(a).filter(x => x && x.score != null && x.score < 0.9 && !['informative', 'notApplicable', 'manual'].includes(x.scoreDisplayMode) && x.title)
      .sort((x, y) => x.score - y.score).slice(0, 14).map(x => ({ problema: x.title, detalle: x.displayValue || '' }));
    const shot = a['final-screenshot'] && a['final-screenshot'].details && a['final-screenshot'].details.data;
    return {
      puntajes: { velocidad: cat('performance'), seo: cat('seo'), accesibilidad: cat('accessibility'), buenas_practicas: cat('best-practices') },
      metricas: { fcp: val('first-contentful-paint'), lcp: val('largest-contentful-paint'), tbt: val('total-blocking-time'), cls: val('cumulative-layout-shift'), speed_index: val('speed-index') },
      fallas, captura: typeof shot === 'string' && shot.startsWith('data:image') ? shot : null,
    };
  } finally { clearTimeout(t); }
}

// ---------- Gemini ----------
const ESQUEMA = {
  type: 'OBJECT',
  properties: {
    rubro: { type: 'STRING' },
    publico_objetivo: { type: 'STRING' },
    resumen: { type: 'STRING' },
    puntaje_marketing: { type: 'INTEGER' },
    atractivo_visual: { type: 'OBJECT', properties: { puntaje: { type: 'INTEGER' }, comentario: { type: 'STRING' } }, required: ['puntaje', 'comentario'] },
    fortalezas: { type: 'ARRAY', items: { type: 'STRING' } },
    hallazgos: {
      type: 'ARRAY',
      items: { type: 'OBJECT', properties: {
        area: { type: 'STRING', enum: ['Velocidad', 'SEO', 'Accesibilidad', 'Marketing y contenido', 'Diseño', 'Buenas prácticas'] },
        gravedad: { type: 'STRING', enum: ['Alta', 'Media', 'Baja'] },
        problema: { type: 'STRING' }, como_arreglarlo: { type: 'STRING' } },
        required: ['area', 'gravedad', 'problema', 'como_arreglarlo'] },
    },
    mejoras_rapidas: { type: 'ARRAY', items: { type: 'STRING' } },
    plan_30_dias: { type: 'ARRAY', items: { type: 'STRING' } },
    servicios_mindtech: { type: 'ARRAY', items: { type: 'OBJECT', properties: { id: { type: 'STRING', enum: CATALOGO.map(c => c.id) }, motivo: { type: 'STRING' } }, required: ['id', 'motivo'] } },
  },
  required: ['rubro', 'resumen', 'puntaje_marketing', 'atractivo_visual', 'fortalezas', 'hallazgos', 'mejoras_rapidas', 'plan_30_dias', 'servicios_mindtech'],
};

function prompt(d, html, ps) {
  return `Eres un consultor senior de marketing digital, SEO y desarrollo web de Mindtech (Chile). Auditas sitios web de pymes y explicas todo en español de Chile, claro, directo y sin tecnicismos innecesarios (trato de "tú").

SITIO AUDITADO: ${d.urlFinal}
NOMBRE DE LA EMPRESA (si lo dio): ${d.empresa || 'no indicado'}
LO QUE CUENTA EL DUEÑO (texto libre, puede estar vacío): """${d.notas || ''}"""

MEDICIONES DE GOOGLE PAGESPEED (móvil):
${ps ? JSON.stringify({ puntajes: ps.puntajes, metricas: ps.metricas, problemas_detectados: ps.fallas }) : 'No disponibles esta vez (usa solo el HTML y las imágenes).'}

ANÁLISIS DEL HTML:
${html ? JSON.stringify(html) : 'No se pudo leer el HTML (el sitio puede bloquear lectores automáticos).'}

Las imágenes adjuntas (si hay) son la captura del sitio y/o capturas que subió el dueño. Úsalas para evaluar el diseño.

SERVICIOS DE MINDTECH QUE PUEDES RECOMENDAR (por id): ${CATALOGO.map(c => c.id + ' = ' + c.nombre).join('; ')}

INSTRUCCIONES
- rubro y publico_objetivo: deducidos del contenido. Si no hay datos suficientes, dilo en vez de inventar.
- puntaje_marketing (0-100): claridad del mensaje, propuesta de valor, llamados a la acción, formas de contacto y confianza.
- atractivo_visual.puntaje (1-10): solo si hay imagen; si no hay, usa 5 y di en el comentario que no pudiste verlo.
- hallazgos: entre 6 y 10, ordenados de más a menos grave. Cada uno con el problema concreto de ESTE sitio y cómo arreglarlo paso a paso (si es técnico, di qué pedirle a quien lo desarrolló).
- mejoras_rapidas: 3 a 5 cosas que se hacen en menos de un día.
- plan_30_dias: 4 acciones, una por semana.
- servicios_mindtech: máximo 2, solo si de verdad resuelven un problema encontrado.
- No inventes datos que no estén arriba. No prometas resultados.`;
}

async function gemini(d, html, ps, imagenes, key) {
  const partes = [{ text: prompt(d, html, ps) }];
  const imgs = [];
  if (ps && ps.captura) imgs.push(ps.captura);
  imgs.push(...imagenes);
  for (const im of imgs.slice(0, 4)) {
    const m = /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(im);
    if (m) partes.push({ inline_data: { mime_type: m[1], data: m[2] } });
  }
  let ultimo = 'sin modelo';
  for (const modelo of MODELOS) {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 40000);
    try {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${modelo}:generateContent`, {
        method: 'POST', signal: ctl.signal,
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify({ contents: [{ role: 'user', parts: partes }], generationConfig: { temperature: 0.4, responseMimeType: 'application/json', responseSchema: ESQUEMA } }),
      });
      if (r.ok) {
        const data = await r.json();
        const txt = data?.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('') || '';
        return { modelo, json: JSON.parse(txt) };
      }
      ultimo = `${modelo}: ${r.status}`;
      if (![400, 404, 429, 503].includes(r.status)) break;
    } catch (e) { ultimo = `${modelo}: ${e.message}`; } finally { clearTimeout(t); }
  }
  throw new Error(ultimo);
}

// ---------- Handler ----------
module.exports = async (req, res) => {
  // Solo el propio sitio (mismo dominio) y mindtechanalytics.com pueden usar esta API desde un navegador.
  const origen = req.headers.origin;
  if (origen) {
    let host = ''; try { host = new URL(origen).host; } catch {}
    const propio = host && host === req.headers.host;
    if (!propio && !ORIGENES.includes(origen)) return res.status(403).json({ error: 'Origen no permitido.' });
    res.setHeader('Access-Control-Allow-Origin', origen); res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Usa POST' });
  const key = process.env.GEMINI_API_KEY;
  if (!key) return res.status(500).json({ error: 'Falta configurar GEMINI_API_KEY en Vercel.' });

  const d = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
  if (d.web_confirm) return res.status(400).json({ error: 'Solicitud no válida.' }); // campo trampa anti-bots
  const correo = String(d.correo || '').trim().slice(0, 120);
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(correo)) return res.status(400).json({ error: 'Escribe un correo válido para enviarte el resultado.' });
  const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'x').split(',')[0].trim();
  if (!d.acepta_terminos || !d.es_dueno) return res.status(400).json({ error: 'Debes aceptar el tratamiento de datos y confirmar que tienes permiso para auditar el sitio.' });
  let url0;
  try { url0 = normalizarUrl(d.url); await verificarPublico(url0); } catch (e) { return res.status(400).json({ error: e.message || 'La dirección del sitio no es válida.' }); }
  let cupo;
  try { cupo = await almacen.reservar({ ip, correo, acepta_marketing: d.acepta_marketing }); }
  catch (e) { console.error('Límite:', e.message); return res.status(503).json({ error: 'No pudimos validar tu cupo ahora. Intenta de nuevo en unos minutos.' }); }
  if (!cupo.ok) return res.status(429).json({ error: `Llegaste al máximo de ${MAX_POR_DIA} auditorías gratis cada 24 horas. Vuelve más tarde o escríbenos y la hacemos contigo.` });

  try {
    const url = normalizarUrl(d.url);
    await verificarPublico(url);
    const empresa = String(d.empresa || '').slice(0, 100), notas = String(d.notas || '').slice(0, 1500);
    const imagenes = (Array.isArray(d.imagenes) ? d.imagenes : []).filter(x => typeof x === 'string' && x.length < 1500000).slice(0, 3);

    const [rHtml, rPs] = await Promise.allSettled([descargarHtml(url), pagespeed(url.href)]);
    const pagina = rHtml.status === 'fulfilled' ? rHtml.value : null;
    const ps = rPs.status === 'fulfilled' ? rPs.value : null;
    if (!pagina && !ps) {
      const motivo = rHtml.reason && rHtml.reason.message ? rHtml.reason.message : 'No pudimos abrir el sitio.';
      return res.status(422).json({ error: 'No pudimos acceder a ese sitio. ' + motivo + ' Revisa que sea público y esté en línea.' });
    }
    const urlFinal = pagina ? pagina.urlFinal : url.href;
    const html = pagina ? Object.assign(analizarHtml(pagina.html, urlFinal), { https: pagina.https, codigo_http: pagina.status }) : null;

    let ia = null, modelo = null, avisoIA = null;
    try { const g = await gemini({ urlFinal, empresa, notas }, html, ps, imagenes, key); ia = g.json; modelo = g.modelo; }
    catch (e) { console.error('Gemini:', e.message); avisoIA = 'El análisis con IA no estuvo disponible en este momento (límite de uso). Te mostramos igual las mediciones de Google.'; }

    if (ia) {
      ia.puntaje_marketing = Math.max(0, Math.min(100, Number(ia.puntaje_marketing) || 0));
      if (ia.atractivo_visual) ia.atractivo_visual.puntaje = Math.max(1, Math.min(10, Number(ia.atractivo_visual.puntaje) || 5));
      ia.servicios_mindtech = (ia.servicios_mindtech || []).map(s => ({ ...s, nombre: (CATALOGO.find(c => c.id === s.id) || {}).nombre })).filter(s => s.nombre);
      const orden = { Alta: 0, Media: 1, Baja: 2 };
      ia.hallazgos = (ia.hallazgos || []).sort((a, b) => orden[a.gravedad] - orden[b.gravedad]);
    }
    const nums = [ps?.puntajes.velocidad, ps?.puntajes.seo, ps?.puntajes.accesibilidad, ps?.puntajes.buenas_practicas, ia?.puntaje_marketing].filter(n => typeof n === 'number');
    const general = nums.length ? Math.round(nums.reduce((a, b) => a + b, 0) / nums.length) : null;

    await almacen.completar({ ipHash: cupo.ipHash, correo, sitio: urlFinal, puntaje: general });

    // Aviso de nuevo contacto (opcional): envía los datos a un webhook si está configurado
    if (process.env.LEAD_WEBHOOK_URL) {
      fetch(process.env.LEAD_WEBHOOK_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ fecha: new Date().toISOString(), correo, empresa, sitio: urlFinal, puntaje_general: general }) }).catch(() => {});
    }
    return res.status(200).json({
      sitio: urlFinal, general, puntajes: ps ? ps.puntajes : null, metricas: ps ? ps.metricas : null,
      captura: ps ? ps.captura : null, html: html ? { titulo: html.titulo, descripcion: html.descripcion, h1: html.h1, palabras: html.palabras, imagenes: html.imagenes, imagenes_sin_alt: html.imagenes_sin_alt, https: html.https } : null,
      ia, aviso_ia: avisoIA, aviso_ps: ps ? null : 'No se pudo obtener la medición de velocidad de Google esta vez.', modelo,
    });
  } catch (e) {
    return res.status(400).json({ error: e.message || 'No se pudo auditar el sitio.' });
  }
};
module.exports.__deps = deps;
