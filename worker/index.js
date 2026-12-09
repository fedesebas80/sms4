// Endpoint POST /api/cotizador: recibe el pedido del cotizador rápido y lo reenvía al
// workflow de Twenty CRM. El resto del sitio lo sirven los assets estáticos.

const ALLOWED_ORIGINS = new Set([
  'https://somos4studio.com.ar',
  'https://www.somos4studio.com.ar',
  'https://sms4.b2it-24a.workers.dev',
]);

const LIMITS = { nombre: 60, whatsapp: 25, opcion: 60, det: 600 };

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/api/cotizador') return handleCotizador(request, env, ctx);
    if (url.pathname.startsWith('/api/')) return json({ ok: false, error: 'not_found' }, 404);
    return env.ASSETS.fetch(request);
  },
};

async function handleCotizador(request, env, ctx) {
  if (request.method !== 'POST') return json({ ok: false, error: 'method' }, 405, { Allow: 'POST' });

  const origin = request.headers.get('Origin') || '';
  if (!ALLOWED_ORIGINS.has(origin) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
    return json({ ok: false, error: 'origin' }, 403);
  }

  const len = Number(request.headers.get('Content-Length') || 0);
  if (len > 4096) return json({ ok: false, error: 'too_large' }, 413);

  let body;
  try {
    const text = await request.text();
    if (text.length > 4096) return json({ ok: false, error: 'too_large' }, 413);
    body = JSON.parse(text);
  } catch {
    return json({ ok: false, error: 'bad_json' }, 400);
  }
  if (!body || typeof body !== 'object') return json({ ok: false, error: 'bad_json' }, 400);

  // Honeypot: los bots completan el campo oculto. Respondemos OK y descartamos.
  if (clean(body.web, 100)) return json({ ok: true }, 202);

  if (env.LEADS_RL) {
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    const { success } = await env.LEADS_RL.limit({ key: ip });
    if (!success) return json({ ok: false, error: 'rate_limited' }, 429);
  }

  const nombre = clean(body.nombre, LIMITS.nombre);
  const phone = normalizePhoneAR(clean(body.whatsapp, LIMITS.whatsapp));
  if (nombre.length < 2) return json({ ok: false, error: 'nombre' }, 422);
  if (!phone) return json({ ok: false, error: 'whatsapp' }, 422);

  const pedido = {
    archivo: clean(body.archivo, LIMITS.opcion),
    tipo: clean(body.tipo, LIMITS.opcion),
    material: clean(body.material, LIMITS.opcion),
    colores: clean(body.colores, LIMITS.opcion),
    tam: clean(body.tam, LIMITS.opcion),
    cant: Math.min(100000, Math.max(1, parseInt(body.cant, 10) || 1)),
    det: clean(body.det, LIMITS.det, true),
    canal: body.canal === 'email' ? 'email' : 'whatsapp',
  };

  const payload = buildPayload(nombre, phone, pedido);

  if (!env.TWENTY_COTIZADOR_WEBHOOK) {
    console.error('Falta el secreto TWENTY_COTIZADOR_WEBHOOK');
    return json({ ok: false, error: 'not_configured' }, 503);
  }

  // No hacemos esperar al cliente: respondemos ya y el envío a Twenty sigue en segundo plano.
  ctx.waitUntil(
    fetch(env.TWENTY_COTIZADOR_WEBHOOK, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
      .then(async (r) => {
        if (!r.ok) console.error('Twenty respondió', r.status, (await r.text()).slice(0, 300));
      })
      .catch((e) => console.error('Error enviando a Twenty', String(e))),
  );

  return json({ ok: true }, 202);
}

export function buildPayload(nombre, phone, p) {
  const parts = nombre.split(/\s+/);
  const firstName = parts.shift();
  const lastName = parts.join(' ');
  const tipoCorto = p.archivo.startsWith('No') ? `${p.tipo} con diseño` : p.tipo || 'Pedido';
  const canal = p.canal === 'email' ? 'email' : 'WhatsApp';
  const telVisible = phone.national ? `+54 9 ${phone.national}` : `+${phone.digits}`;

  const filas = [
    ['Archivo', p.archivo],
    ['Tipo', p.tipo],
    ['Material', p.material],
    ['Colores', p.colores],
    ['Tamaño', p.tam],
    ['Cantidad', `${p.cant} u.`],
  ].filter(([, v]) => v);
  if (p.det) filas.push(['Detalle', p.det]);

  const noteMarkdown = [
    `**Origen:** cotizador rápido de somos4studio.com.ar (siguió por ${canal})`,
    `**Nombre:** ${md(nombre)}`,
    `**WhatsApp:** ${telVisible}`,
    '',
    ...filas.map(([k, v]) => `**${k}:** ${md(v)}`),
    '',
    `[Responder por WhatsApp](${phone.waLink})`,
  ].join('\n');

  const emailHtml = `<div style="font-family:Arial,sans-serif;font-size:15px;color:#1c2127">
<p><b>Nuevo lead del cotizador rápido de la web.</b> El cliente siguió por ${canal}: si no te escribió, contactalo vos.</p>
<table cellpadding="6" style="border-collapse:collapse">
<tr><td style="color:#667">Nombre</td><td><b>${html(nombre)}</b></td></tr>
<tr><td style="color:#667">WhatsApp</td><td><b>${html(telVisible)}</b></td></tr>
${filas.map(([k, v]) => `<tr><td style="color:#667">${k}</td><td>${html(v)}</td></tr>`).join('\n')}
</table>
<p><a href="${phone.waLink}" style="display:inline-block;background:#25d366;color:#fff;padding:10px 16px;border-radius:8px;text-decoration:none;font-weight:bold">Responder por WhatsApp</a></p>
<p style="color:#667;font-size:13px">Ya quedó cargado en Twenty CRM como oportunidad nueva.</p>
</div>`;

  return {
    firstName,
    lastName,
    phoneNumber: phone.national || phone.digits,
    opportunityName: `Cotizador web · ${tipoCorto} · ${nombre}`,
    noteTitle: `Cotizador web · ${nombre}`,
    noteMarkdown,
    emailSubject: `Nuevo lead del cotizador web: ${nombre}`,
    emailHtml,
  };
}

// Devuelve { national: 10 dígitos AR | '', digits, waLink } o null si no parece un teléfono.
export function normalizePhoneAR(raw) {
  let d = String(raw || '').replace(/\D/g, '');
  if (d.length < 8 || d.length > 15) return null;
  const intl = /^\s*(\+|00)/.test(raw) && !d.startsWith('54') && !d.startsWith('0054');
  if (intl) {
    d = d.replace(/^00/, '');
    return { national: '', digits: d, waLink: `https://wa.me/${d}` };
  }
  d = d.replace(/^0054/, '').replace(/^54/, '');
  if (d.startsWith('9') && d.length === 11) d = d.slice(1);
  if (d.startsWith('0')) d = d.slice(1);
  // Formato viejo: característica + 15 + número (ej. 379 15 4466555).
  if (d.length === 12) {
    for (const i of [2, 3, 4]) {
      if (d.slice(i, i + 2) === '15') { d = d.slice(0, i) + d.slice(i + 2); break; }
    }
  }
  if (d.length !== 10) return null;
  return { national: d, digits: `549${d}`, waLink: `https://wa.me/549${d}` };
}

function clean(v, max, multiline = false) {
  if (typeof v !== 'string' && typeof v !== 'number') return '';
  let s = String(v).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
  s = multiline ? s.replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n') : s.replace(/\s+/g, ' ');
  return s.trim().slice(0, max);
}

function html(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function md(s) {
  // Evita que el texto del cliente arme links o formato en la nota.
  return String(s).replace(/([\\`*_[\]#<>|])/g, '\\$1').replace(/\n/g, '  \n');
}

function json(obj, status = 200, extra = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra },
  });
}
