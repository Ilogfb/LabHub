// =====================================================================
//  LabHub — Pedidos de equipos con aprobación (como los pedidos de TAB)
//  Se carga después de app.js y usa sus utilidades ($, esc, sb, toast…).
//  La seguridad está en la base (supabase/14-pedidos-y-usuarios.sql);
//  acá solo se dibuja y se llaman crear/resolver/cancelar/entregar.
// =====================================================================
(() => {
  const MENSAJES = {
    FALTA_MOTIVO: 'Escribí el motivo.',
    FECHAS_INVALIDAS: 'Revisá las fechas: la devolución no puede ser antes del retiro.',
    EN_EL_PASADO: 'La fecha de retiro ya pasó.',
    MUY_LARGO: 'El préstamo puede ser de hasta 30 días.',
    MUY_LEJOS: 'Todavía no se puede pedir con tanta anticipación.',
    EQUIPO_NO_PEDIBLE: 'Ese equipo no se puede pedir ahora.',
    PEDIDO_REPETIDO: 'Ya tenés un pedido abierto de ese equipo.',
    NO_PENDIENTE: 'Ese pedido ya fue resuelto.',
    PROPIA_RESERVA: 'No podés aprobar tu propio pedido: tiene que hacerlo otra persona.',
    EQUIPO_RESERVADO: 'Ese equipo ya está comprometido en esas fechas con otro pedido.',
    NO_APROBADO: 'Ese pedido todavía no está aprobado.',
    YA_CERRADA: 'Ese pedido ya estaba cerrado.',
    EQUIPO_NO_DISPONIBLE: 'El equipo no está disponible: todavía lo tiene otra persona o está en mantenimiento.',
    SIN_PERMISO: 'Tu usuario no tiene permiso para hacer esto.',
  };
  // Colores de estado como en TAB: verde, amarillo, naranja, azul, rojo
  const ESTADO = {
    solicitado: { texto: 'Solicitado', color: 'azul' },
    aprobado: { texto: 'Aprobado', color: 'azul' },
    entregado: { texto: 'Entregado', color: 'nar' },
    devuelto: { texto: 'Devuelto', color: 'verde' },
    rechazado: { texto: 'Rechazado', color: 'rojo' },
    cancelado: { texto: 'Cancelado', color: 'gris' },
  };
  const ESTADO_EQUIPO = { Disponible: 'verde', Prestado: 'nar', 'En mantenimiento': 'rojo', 'De baja': 'rojo' };

  const P = { equipos: [], pedidos: [], texto: '', cargado: false, pestana: 'turnos' };
  const raiz = () => $('#pedidos-raiz');
  const mensaje = (e) => {
    const m = String(e?.message || e || '');
    const k = Object.keys(MENSAJES).find((c) => m.includes(c));
    return k ? MENSAJES[k] : traducirError(e).message;
  };
  const hoyISO = () => new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10);   // Uruguay: UTC-3
  const dif = (iso) => Math.round((new Date(`${iso}T00:00:00Z`) - new Date(`${hoyISO()}T00:00:00Z`)) / 864e5);
  const dia = (iso) => new Date(`${iso}T12:00:00Z`).toLocaleDateString('es-UY', { weekday: 'short', day: '2-digit', month: '2-digit', timeZone: 'UTC' });
  const staff = () => typeof apruebaReservas === 'function' && apruebaReservas();
  const opera = () => typeof puedeOperar === 'function' && puedeOperar();
  const pill = (color, texto) => `<span class="pill ${color}">${esc(texto)}</span>`;

  // Plazo de devolución, como en TAB: en plazo / por vencer / vencido
  function plazo(p) {
    if (p.estado_final === 'entregado') {
      const d = dif(p.fecha_hasta);
      if (d < 0) return `<span class="plazo vencido">Vencido hace ${d === -1 ? '1 día' : `${-d} días`}</span>`;
      if (d === 0) return '<span class="plazo pronto">Se devuelve hoy</span>';
      if (d === 1) return '<span class="plazo pronto">Se devuelve mañana</span>';
      return `<span class="plazo ok">Faltan ${d} días</span>`;
    }
    if (p.estado_final === 'aprobado') {
      const d = dif(p.fecha_desde);
      return `<span class="plazo ok">${d < 0 ? 'Para retirar' : d === 0 ? 'Retiro hoy' : d === 1 ? 'Retiro mañana' : `Retiro en ${d} días`}</span>`;
    }
    return '';
  }

  async function cargar() {
    if (!sb) return;
    const [eq, pe] = await Promise.all([
      sb.from('v_equipos_reservables').select('*').order('nombre'),
      sb.from('v_pedidos').select('*').order('creado_en', { ascending: false }).limit(300),
    ]);
    if (eq.error) throw eq.error;
    P.equipos = eq.data || [];
    P.pedidos = pe.error ? [] : (pe.data || []);
    P.cargado = true;
  }

  function dibujar() {
    const r = raiz(); if (!r) return;
    const yo = estado.usuario?.id;
    const mios = P.pedidos.filter((p) => p.solicitante_id === yo);
    const porAprobar = staff() ? P.pedidos.filter((p) => p.estado_final === 'solicitado') : [];
    const paraEntregar = opera() ? P.pedidos.filter((p) => p.estado_final === 'aprobado') : [];
    const cuenta = $('#ped-cuenta');
    if (cuenta) { const n = porAprobar.length + paraEntregar.length; cuenta.textContent = n; cuenta.classList.toggle('hidden', !n); }

    const filtro = P.texto.trim().toLowerCase();
    const equipos = P.equipos.filter((e) => !filtro || [e.nombre, e.codigo_serie, e.categoria, e.marca_modelo, e.ubicacion].some((v) => v && String(v).toLowerCase().includes(filtro)));

    r.innerHTML = `
      <div class="mb-3">
        <h2 class="text-lg font-semibold text-titulo">Pedir un equipo</h2>
        <p class="text-sm text-slate-500">Pedí un equipo prestado por varios días. ${staff() ? 'Vos aprobás los pedidos de los demás.' : 'Un administrador o asistente lo aprueba y después lo retirás en el laboratorio.'}</p>
      </div>
      ${bloquePedidos('Por aprobar', porAprobar, 'No hay pedidos por aprobar.', true)}
      ${bloquePedidos('Para entregar', paraEntregar, 'No hay pedidos aprobados para entregar.', true)}
      ${bloquePedidos('Mis pedidos', mios, 'Todavía no pediste ningún equipo.', false)}
      <div class="mb-2 mt-5 flex flex-wrap items-center justify-between gap-2">
        <h3 class="text-base font-semibold text-titulo">Equipos del laboratorio</h3>
        <input id="ped-buscar" type="search" value="${esc(P.texto)}" placeholder="Buscar equipo" class="w-full max-w-[16rem] rounded-lg border border-slate-300 px-3 py-2 text-sm" aria-label="Buscar equipo">
      </div>
      ${equipos.length ? `<div class="grilla-eq">${equipos.map(tarjeta).join('')}</div>` : `<p class="rounded-xl border border-slate-200 bg-superficie px-4 py-8 text-center text-sm text-slate-500">${P.equipos.length ? 'Sin resultados.' : 'Todavía no hay equipos para pedir.'}</p>`}`;
    const b = $('#ped-buscar');
    if (P.texto) { b.focus(); b.setSelectionRange(b.value.length, b.value.length); }
  }

  function tarjeta(e) {
    const color = ESTADO_EQUIPO[e.estado] || 'gris';
    return `
      <article class="eq-card">
        <div class="lomo"><small>COD</small><b>${esc(String(e.codigo_serie).slice(-4))}</b></div>
        <div class="datos">
          <h4>${esc(e.nombre)}</h4>
          <p class="sub">${[e.categoria, e.marca_modelo, e.ubicacion && `📍 ${e.ubicacion}`].filter(Boolean).map(esc).join(' · ')}</p>
          <div class="pie">
            ${pill(color, e.estado)}
            <button type="button" data-pedir="${e.id}" class="rounded-lg bg-marca-500 px-3 py-1.5 text-sm font-semibold text-white hover:bg-marca-600">Pedir</button>
          </div>
        </div>
      </article>`;
  }

  function bloquePedidos(titulo, lista, vacio, ocultarSiVacio) {
    if (ocultarSiVacio && !lista.length) return '';
    return `
      <section class="mt-4">
        <h3 class="mb-2 text-base font-semibold text-titulo">${titulo} <span class="text-sm font-normal text-slate-500">${lista.length || ''}</span></h3>
        ${lista.length ? `<ul class="divide-y divide-slate-200 overflow-hidden rounded-xl border border-slate-200 bg-superficie">${lista.map(fila).join('')}</ul>`
          : `<p class="rounded-xl border border-slate-200 bg-superficie px-4 py-6 text-center text-sm text-slate-500">${vacio}</p>`}
      </section>`;
  }

  function fila(p) {
    const e = ESTADO[p.estado_final] || ESTADO.solicitado;
    const yo = estado.usuario?.id;
    const propio = p.solicitante_id === yo;
    const acciones = [];
    if (p.estado_final === 'solicitado' && staff() && !propio) {
      acciones.push(`<button type="button" data-ped-aprobar="${p.id}" class="rounded-lg bg-marca-500 px-3 py-1.5 text-sm font-semibold text-white hover:bg-marca-600">Aprobar</button>`,
        `<button type="button" data-ped-rechazar="${p.id}" class="rounded-lg border border-red-300 px-3 py-1.5 text-sm font-semibold text-red-700 hover:bg-red-50">Rechazar</button>`);
    }
    if (p.estado_final === 'aprobado' && opera()) acciones.push(`<button type="button" data-ped-entregar="${p.id}" class="rounded-lg bg-marca-500 px-3 py-1.5 text-sm font-semibold text-white hover:bg-marca-600">Registrar entrega</button>`);
    if (['solicitado', 'aprobado'].includes(p.estado_final) && (propio || staff())) acciones.push(`<button type="button" data-ped-cancelar="${p.id}" class="rounded-lg px-2.5 py-1.5 text-sm font-medium text-slate-600 hover:bg-slate-100">Cancelar</button>`);
    return `
      <li class="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3">
        <div class="min-w-0 flex-1 basis-56">
          <p class="font-medium">${esc(p.equipo_nombre)} <span class="font-mono text-xs font-normal text-slate-500">${esc(p.equipo_codigo)}</span></p>
          <p class="text-xs text-slate-600">${dia(p.fecha_desde)} → ${dia(p.fecha_hasta)} · ${esc(p.motivo)}</p>
          ${!propio ? `<p class="text-xs text-slate-500">Pidió ${esc(p.solicitante)}</p>` : ''}
          ${p.motivo_resolucion ? `<p class="text-xs text-slate-500">${esc(p.resuelto_por_nombre || '')}: ${esc(p.motivo_resolucion)}</p>` : ''}
        </div>
        <div class="flex shrink-0 flex-wrap items-center gap-2">${plazo(p)}${pill(e.color, e.texto)}${acciones.join('')}</div>
      </li>`;
  }

  function dialogo(html) {
    const d = document.createElement('dialog');
    d.className = 'w-[min(26rem,calc(100vw-2rem))] rounded-2xl border-0 bg-superficie p-5 text-slate-800 shadow-xl';
    d.innerHTML = html;
    document.body.append(d);
    d.addEventListener('close', () => d.remove());
    d.showModal();
    return d;
  }

  function pedir(id) {
    const e = P.equipos.find((x) => x.id === id); if (!e) return;
    const hoy = hoyISO();
    const d = dialogo(`
      <h3 class="mb-1 text-lg font-semibold">Pedir ${esc(e.nombre)}</h3>
      <p class="mb-3 text-sm text-slate-500">${esc(e.codigo_serie)} · ${esc(e.estado)}</p>
      <form method="dialog" id="f-ped" class="grid gap-3">
        <div class="grid grid-cols-2 gap-3">
          <label class="text-sm">Retiro<input name="desde" type="date" required min="${hoy}" value="${hoy}" class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2"></label>
          <label class="text-sm">Devolución<input name="hasta" type="date" required min="${hoy}" value="${hoy}" class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2"></label>
        </div>
        <label class="text-sm">Motivo o práctica
          <textarea name="motivo" required rows="2" maxlength="200" class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2" placeholder="Ej.: práctica de pesaje, grupo 3"></textarea></label>
        <p id="ped-error" class="hidden text-sm font-medium text-red-700"></p>
        <div class="flex justify-end gap-2">
          <button type="button" data-cerrar class="rounded-lg border border-slate-300 px-4 py-2 text-sm">Cancelar</button>
          <button type="submit" class="rounded-lg bg-marca-500 px-4 py-2 text-sm font-semibold text-white">Enviar pedido</button>
        </div>
      </form>`);
    d.querySelector('[data-cerrar]').onclick = () => d.close();
    d.querySelector('[name=desde]').addEventListener('change', (ev) => {
      const h = d.querySelector('[name=hasta]'); h.min = ev.target.value; if (h.value < ev.target.value) h.value = ev.target.value;
    });
    d.querySelector('#f-ped').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const f = new FormData(ev.currentTarget);
      const btn = ev.submitter || d.querySelector('[type=submit]'); btn.disabled = true;
      const { error } = await sb.rpc('crear_pedido', { p_equipo_id: id, p_desde: f.get('desde'), p_hasta: f.get('hasta'), p_motivo: String(f.get('motivo') || '') });
      if (error) { const x = d.querySelector('#ped-error'); x.textContent = mensaje(error); x.classList.remove('hidden'); btn.disabled = false; return; }
      d.close(); toast('Pedido enviado: te avisamos cuando lo aprueben.'); refrescar();
    });
  }

  function rechazar(id) {
    const d = dialogo(`
      <h3 class="mb-2 text-lg font-semibold">Rechazar pedido</h3>
      <form method="dialog" id="f-rech-ped" class="grid gap-3">
        <label class="text-sm">Motivo<textarea name="motivo" required rows="2" maxlength="200" class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2"></textarea></label>
        <div class="flex justify-end gap-2">
          <button type="button" data-cerrar class="rounded-lg border border-slate-300 px-4 py-2 text-sm">Volver</button>
          <button type="submit" class="rounded-lg bg-red-600 px-4 py-2 text-sm font-semibold text-white">Rechazar</button>
        </div></form>`);
    d.querySelector('[data-cerrar]').onclick = () => d.close();
    d.querySelector('#f-rech-ped').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const { error } = await sb.rpc('resolver_pedido', { p_id: id, p_aprobar: false, p_motivo: String(new FormData(ev.currentTarget).get('motivo') || '') });
      d.close(); toast(error ? mensaje(error) : 'Pedido rechazado.'); refrescar();
    });
  }

  async function refrescar() {
    try { await cargar(); } catch (e) { toast(mensaje(e)); P.cargado = true; }
    dibujar();
  }

  // ---------- Pestañas Reservas | Pedidos ----------
  function pestana(nombre) {
    P.pestana = nombre;
    $('#reservas-raiz').classList.toggle('hidden', nombre !== 'turnos');
    $('#pedidos-raiz').classList.toggle('hidden', nombre !== 'pedidos');
    document.querySelectorAll('#res-pestanas [data-pest]').forEach((b) => b.classList.toggle('on', b.dataset.pest === nombre));
    if (nombre === 'pedidos') refrescar();
  }
  document.addEventListener('click', async (ev) => {
    const tab = ev.target.closest('#res-pestanas [data-pest]');
    if (tab) return pestana(tab.dataset.pest);
    const t = ev.target.closest('[data-pedir],[data-ped-aprobar],[data-ped-rechazar],[data-ped-entregar],[data-ped-cancelar]');
    if (!t || !t.closest('#pedidos-raiz')) return;
    if (t.dataset.pedir) return pedir(Number(t.dataset.pedir));
    if (t.dataset.pedRechazar) return rechazar(Number(t.dataset.pedRechazar));
    t.disabled = true;
    if (t.dataset.pedAprobar) {
      const { error } = await sb.rpc('resolver_pedido', { p_id: Number(t.dataset.pedAprobar), p_aprobar: true });
      toast(error ? mensaje(error) : 'Pedido aprobado.');
    } else if (t.dataset.pedEntregar) {
      const { error } = await sb.rpc('entregar_pedido', { p_id: Number(t.dataset.pedEntregar) });
      toast(error ? mensaje(error) : 'Entrega registrada: el equipo quedó prestado.');
      if (!error && typeof cargarDatos === 'function') cargarDatos();
    } else if (t.dataset.pedCancelar) {
      if (!confirm('¿Cancelar este pedido?')) { t.disabled = false; return; }
      const { error } = await sb.rpc('cancelar_pedido', { p_id: Number(t.dataset.pedCancelar) });
      toast(error ? mensaje(error) : 'Pedido cancelado.');
    }
    refrescar();
  });
  document.addEventListener('input', (ev) => {
    if (ev.target.id === 'ped-buscar') { P.texto = ev.target.value; dibujar(); }
  });
  setInterval(() => { if (document.visibilityState === 'visible' && P.pestana === 'pedidos' && !document.querySelector('dialog[open]') && $('[data-vista="reservas"]:not(.hidden)')) refrescar(); }, 60000);
  window.cargarPedidos = refrescar;
  if (sesionActiva) refrescar();
})();
