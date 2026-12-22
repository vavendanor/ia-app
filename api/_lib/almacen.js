// Límite por persona (2 cada 24 h) y registro de auditorías en Supabase.
// Variables: SUPABASE_URL, SUPABASE_SERVICE_KEY, IP_SALT (opcional), MAX_POR_DIA (por defecto 2).
const crypto = require('crypto');

const MAX_POR_DIA = Number(process.env.MAX_POR_DIA || 2);
const URL_BASE = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
const KEY = process.env.SUPABASE_SERVICE_KEY || '';
const activo = () => Boolean(URL_BASE && KEY);

const hashIp = ip => crypto.createHash('sha256').update((process.env.IP_SALT || 'mindtech') + '|' + ip).digest('hex');
const cab = () => ({ apikey: KEY, Authorization: 'Bearer ' + KEY, 'Content-Type': 'application/json' });

// Respaldo en memoria (solo si falta Supabase): no es confiable en Vercel.
const memoria = new Map();
function limiteMemoria(clave) {
  const ahora = Date.now();
  const lista = (memoria.get(clave) || []).filter(t => ahora - t < 86400000);
  if (lista.length >= MAX_POR_DIA) { memoria.set(clave, lista); return false; }
  lista.push(ahora); memoria.set(clave, lista); return true;
}

async function contar(filtro) {
  const desde = new Date(Date.now() - 86400000).toISOString();
  const r = await fetch(`${URL_BASE}/rest/v1/auditorias?select=id&creado_en=gte.${encodeURIComponent(desde)}&${filtro}`, { headers: { ...cab(), Prefer: 'count=exact', Range: '0-0' } });
  if (!r.ok) throw new Error('Supabase ' + r.status);
  const rango = r.headers.get('content-range') || '*/0';
  return Number(rango.split('/')[1]) || 0;
}

// Devuelve true si la persona todavía puede auditar (y deja constancia del uso).
async function reservar({ ip, correo, acepta_marketing }) {
  const ipHash = hashIp(ip);
  if (!activo()) return { ok: limiteMemoria(ipHash) && limiteMemoria('c|' + correo), ipHash, persistente: false };
  const [porIp, porCorreo] = await Promise.all([
    contar('ip_hash=eq.' + ipHash),
    contar('correo=eq.' + encodeURIComponent(correo.toLowerCase())),
  ]);
  if (porIp >= MAX_POR_DIA || porCorreo >= MAX_POR_DIA) return { ok: false, ipHash, persistente: true };
  const r = await fetch(URL_BASE + '/rest/v1/auditorias', { method: 'POST', headers: { ...cab(), Prefer: 'return=minimal' },
    body: JSON.stringify({ correo: correo.toLowerCase(), ip_hash: ipHash, acepta_marketing: Boolean(acepta_marketing) }) });
  if (!r.ok) throw new Error('Supabase ' + r.status);
  return { ok: true, ipHash, persistente: true };
}

// Completa el registro con el sitio y el puntaje (no es crítico si falla).
async function completar({ ipHash, correo, sitio, puntaje }) {
  if (!activo()) return;
  const q = `ip_hash=eq.${ipHash}&correo=eq.${encodeURIComponent(correo.toLowerCase())}&sitio=is.null`;
  await fetch(URL_BASE + '/rest/v1/auditorias?' + q, { method: 'PATCH', headers: { ...cab(), Prefer: 'return=minimal' },
    body: JSON.stringify({ sitio, puntaje_general: puntaje }) }).catch(() => {});
}
module.exports = { reservar, completar, MAX_POR_DIA, activo };
