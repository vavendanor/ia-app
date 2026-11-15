// Función serverless (Vercel): recibe los datos de la empresa y pide el diagnóstico a Gemini.
// La API key se lee de la variable de entorno GEMINI_API_KEY (nunca va en el navegador).

const CATALOGO = [
  { id: 'landing', nombre: 'Landing Page Pro', precio: '$249.990' },
  { id: 'sitio', nombre: 'Sitio Web Corporativo', precio: '$590.000' },
  { id: 'tienda', nombre: 'Tienda Online', precio: '$890.000' },
  { id: 'seo', nombre: 'SEO Mensual', precio: '$199.990/mes' },
  { id: 'ads', nombre: 'Gestión de Ads (Google + Meta)', precio: '$179.990/mes' },
  { id: 'chatbot', nombre: 'Chatbot IA para WhatsApp', precio: '$349.990' },
  { id: 'auto', nombre: 'Automatización de procesos', precio: '$290.000' },
  { id: 'mant', nombre: 'Mantención y soporte web', precio: '$49.990/mes' },
];

const MODELOS = [process.env.GEMINI_MODEL, 'gemini-3.6-flash', 'gemini-3.5-flash-lite', 'gemini-2.5-flash'].filter(Boolean);

const ESQUEMA = {
  type: 'OBJECT',
  properties: {
    puntaje: { type: 'INTEGER', description: 'Madurez digital de 0 a 100' },
    nivel: { type: 'STRING', enum: ['Inicial', 'En desarrollo', 'Avanzado'] },
    resumen: { type: 'STRING' },
    fortalezas: { type: 'ARRAY', items: { type: 'STRING' } },
    problemas: { type: 'ARRAY', items: { type: 'STRING' } },
    recomendaciones: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: { servicio_id: { type: 'STRING', enum: CATALOGO.map(c => c.id) }, motivo: { type: 'STRING' }, prioridad: { type: 'INTEGER' } },
        required: ['servicio_id', 'motivo', 'prioridad'],
      },
    },
    plan_30_dias: { type: 'ARRAY', items: { type: 'STRING' } },
  },
  required: ['puntaje', 'nivel', 'resumen', 'fortalezas', 'problemas', 'recomendaciones', 'plan_30_dias'],
};

function construirPrompt(d) {
  return `Eres un consultor de transformación digital de Mindtech, empresa chilena que ofrece servicios digitales a pymes.
Analiza esta empresa y entrega un diagnóstico breve, concreto y en español de Chile (trato de "tú").

DATOS DE LA EMPRESA
- Nombre: ${d.empresa || 'Sin nombre'}
- Rubro: ${d.rubro}
- Tamaño: ${d.tamano}
- Tiene sitio web: ${d.web}
- Vende por internet: ${d.ventas}
- Cómo consigue clientes: ${d.clientes}
- Descripción y problema principal (escrito por el cliente): """${d.descripcion}"""

CATÁLOGO DE SERVICIOS DE MINDTECH (solo puedes recomendar estos, usando su id)
${CATALOGO.map(c => `- ${c.id}: ${c.nombre} (${c.precio})`).join('\n')}

INSTRUCCIONES
- puntaje: madurez digital de 0 a 100 según los datos.
- resumen: 2 o 3 frases que mencionen el rubro y el problema que describió.
- fortalezas: 2 puntos. problemas: 2 o 3 puntos.
- recomendaciones: entre 2 y 3 servicios del catálogo, ordenados por prioridad (1 = más urgente), con un motivo de una frase ligado a su problema.
- plan_30_dias: 3 o 4 acciones concretas, una por semana.
- No inventes datos de la empresa que no estén arriba.`;
}

async function llamarGemini(prompt, key) {
  let ultimoError = 'Error desconocido';
  for (const modelo of MODELOS) {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${modelo}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0.4, responseMimeType: 'application/json', responseSchema: ESQUEMA },
      }),
    });
    if (r.ok) {
      const data = await r.json();
      const texto = data?.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('') || '';
      return { modelo, json: JSON.parse(texto) };
    }
    ultimoError = `${modelo}: ${r.status} ${(await r.text()).slice(0, 200)}`;
    if (r.status !== 404 && r.status !== 400 && r.status !== 429) break; // solo prueba otro modelo si este no existe o está sin cuota
  }
  throw new Error(ultimoError);
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Usa POST' });
  const key = process.env.GEMINI_API_KEY;
  if (!key) return res.status(500).json({ error: 'Falta configurar GEMINI_API_KEY en Vercel.' });
  const d = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
  if (!d.descripcion || d.descripcion.trim().length < 15) return res.status(400).json({ error: 'Describe tu negocio con al menos 15 caracteres.' });
  for (const k of Object.keys(d)) if (typeof d[k] === 'string') d[k] = d[k].slice(0, 1200);
  try {
    const { modelo, json } = await llamarGemini(construirPrompt(d), key);
    json.recomendaciones = (json.recomendaciones || [])
      .map(r => ({ ...r, ...(CATALOGO.find(c => c.id === r.servicio_id) || {}) }))
      .filter(r => r.nombre)
      .sort((a, b) => a.prioridad - b.prioridad);
    json.puntaje = Math.max(0, Math.min(100, Number(json.puntaje) || 0));
    return res.status(200).json({ ...json, modelo });
  } catch (e) {
    console.error(e);
    return res.status(502).json({ error: 'La IA no respondió. Intenta de nuevo en unos segundos.' });
  }
};
