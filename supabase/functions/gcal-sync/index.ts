// StockLab — Sincronización de reservas con Google Calendar (función "gcal-sync").
// La llama un Database Webhook de Supabase cuando cambia una fila de public.reservas.
//   - Reserva confirmada → crea el evento en el calendario del laboratorio.
//   - Reserva cancelada o rechazada → borra el evento.
// Usa una cuenta de servicio de Google: los usuarios NO inician sesión con Google.
// Secretos (Supabase → Edge Functions → Secrets), nunca en el repositorio:
//   GOOGLE_SERVICE_ACCOUNT_JSON  contenido del archivo JSON de la cuenta de servicio
//   GOOGLE_CALENDAR_ID           ID del calendario "Laboratorio de Logística"
//   WEBHOOK_SECRET               texto largo al azar; el mismo va en el encabezado x-webhook-secret del webhook
import { createClient } from 'npm:@supabase/supabase-js@2';

const json = (cuerpo: unknown, estado = 200) =>
  new Response(JSON.stringify(cuerpo), { status: estado, headers: { 'Content-Type': 'application/json' } });

const b64url = (datos: ArrayBuffer | string) => {
  const bytes = typeof datos === 'string' ? new TextEncoder().encode(datos) : new Uint8Array(datos);
  let s = ''; bytes.forEach((b) => (s += String.fromCharCode(b)));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

// Token de acceso de la cuenta de servicio (JWT firmado con RS256 → intercambio en Google).
async function tokenGoogle(cuenta: { client_email: string; private_key: string }) {
  const ahora = Math.floor(Date.now() / 1000);
  const cabecera = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const carga = b64url(JSON.stringify({
    iss: cuenta.client_email, scope: 'https://www.googleapis.com/auth/calendar.events',
    aud: 'https://oauth2.googleapis.com/token', iat: ahora, exp: ahora + 3600,
  }));
  const pem = cuenta.private_key.replace(/-----[A-Z ]+-----|\s/g, '');
  const clave = await crypto.subtle.importKey('pkcs8', Uint8Array.from(atob(pem), (c) => c.charCodeAt(0)),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const firma = b64url(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', clave, new TextEncoder().encode(`${cabecera}.${carga}`)));
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${cabecera}.${carga}.${firma}` }),
  });
  if (!r.ok) throw new Error(`Google rechazó la cuenta de servicio: ${r.status}`);
  return (await r.json()).access_token as string;
}

// ID fijo por reserva (solo a-v y 0-9): reintentar nunca duplica el evento.
const idEvento = (id: number) => `slr${id}`;

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json({ error: 'Método no permitido.' }, 405);
  const secreto = Deno.env.get('WEBHOOK_SECRET');
  if (!secreto || req.headers.get('x-webhook-secret') !== secreto) return json({ error: 'No autorizado.' }, 401);

  const evento = await req.json().catch(() => null);
  const r = evento?.record;
  if (!r?.id) return json({ ok: true, ignorado: true });

  const sb = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
  const calendario = encodeURIComponent(Deno.env.get('GOOGLE_CALENDAR_ID')!);
  const cuenta = JSON.parse(Deno.env.get('GOOGLE_SERVICE_ACCOUNT_JSON')!);
  const token = await tokenGoogle(cuenta);
  const api = `https://www.googleapis.com/calendar/v3/calendars/${calendario}/events`;
  const cab = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const id = idEvento(r.id);

  // Ya sincronizada: evita el bucle (actualizar gcal_event_id vuelve a disparar el webhook).
  if (r.estado === 'confirmada' && r.gcal_event_id === id) return json({ ok: true, ignorado: true });

  if (r.estado === 'confirmada') {
    let nombre = 'Laboratorio';
    if (r.tipo === 'equipo') {
      const { data } = await sb.from('equipos').select('nombre').eq('id', r.equipo_id).maybeSingle();
      nombre = data?.nombre || 'Equipo';
    }
    // Sin datos personales: el calendario se comparte con muchas personas.
    const cuerpo = {
      id, summary: `${nombre}: ${String(r.motivo).slice(0, 80)}`,
      description: `Reserva #${r.id} (StockLab)`,
      start: { dateTime: r.inicio, timeZone: 'America/Montevideo' },
      end: { dateTime: r.fin, timeZone: 'America/Montevideo' },
    };
    let res = await fetch(api, { method: 'POST', headers: cab, body: JSON.stringify(cuerpo) });
    if (res.status === 409) res = await fetch(`${api}/${id}`, { method: 'PUT', headers: cab, body: JSON.stringify(cuerpo) });
    if (!res.ok) return json({ error: `Google Calendar: ${res.status} ${await res.text()}` }, 502);
    await sb.from('reservas').update({ gcal_event_id: id }).eq('id', r.id);
    return json({ ok: true, accion: 'creado' });
  }

  if (['cancelada', 'rechazada'].includes(r.estado) && r.gcal_event_id) {
    const res = await fetch(`${api}/${id}`, { method: 'DELETE', headers: cab });
    if (!res.ok && res.status !== 404 && res.status !== 410) return json({ error: `Google Calendar: ${res.status}` }, 502);
    await sb.from('reservas').update({ gcal_event_id: null }).eq('id', r.id);
    return json({ ok: true, accion: 'borrado' });
  }
  return json({ ok: true, ignorado: true });
});
