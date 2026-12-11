// =====================================================================
//  LabHub — Reservas del laboratorio y de equipos
//  Se carga después de app.js y usa sus utilidades ($, $$, esc, sb, toast, estado…).
//  Toda la lógica de seguridad está en la base (supabase/12-reservas.sql);
//  acá solo se dibuja y se llaman las funciones crear/resolver/cancelar.
// =====================================================================
(() => {
  const DIAS = ['Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb', 'Dom'];
  const DIAS_LARGO = ['lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado', 'domingo'];
  const TZ = '-03:00';   // Uruguay no cambia de hora
  const MENSAJES = {
    TURNO_OCUPADO: 'Ese horario ya fue reservado por otra persona. Elegí otro.',
    FUERA_DE_HORARIO: 'Ese horario está fuera del horario del laboratorio.',
    DIA_NO_HABIL: 'El laboratorio no abre ese día.',
    EN_EL_PASADO: 'Ese horario ya pasó.',
    MUY_LEJOS: 'Todavía no se puede reservar con tanta anticipación.',
    FALTA_MOTIVO: 'Escribí el motivo.',
    EQUIPO_NO_RESERVABLE: 'Ese equipo no se puede reservar ahora.',
    HORAS_INVALIDAS: 'La duración debe ser de 1 a 8 horas.',
    NO_PENDIENTE: 'Esa reserva ya fue resuelta.',
    PROPIA_RESERVA: 'No podés aprobar tu propia reserva: tiene que hacerlo otro administrador.',
    YA_EMPEZO: 'La reserva ya empezó: pedile a un administrador que la cancele.',
    YA_CERRADA: 'Esa reserva ya estaba cerrada.',
    SIN_PERMISO: 'Tu usuario no tiene permiso para hacer esto.',
  };
  const ESTADO = {
    pendiente: { texto: 'Pendiente', cls: 'bg-amber-50 text-amber-800 ring-amber-200' },
    confirmada: { texto: 'Confirmada', cls: 'bg-emerald-50 text-emerald-700 ring-emerald-200' },
    rechazada: { texto: 'Rechazada', cls: 'bg-red-50 text-red-700 ring-red-200' },
    cancelada: { texto: 'Cancelada', cls: 'bg-slate-100 text-slate-600 ring-slate-200' },
  };

  const R = {
    cfg: { hora_apertura: 8, hora_cierre: 20, dias_habiles: [1, 2, 3, 4, 5], anticipacion_dias: 60 },
    equipos: [], ocupados: [], mias: [], todas: [],
    recurso: 'espacio',     // 'espacio' o id de equipo (texto)
    lunes: null,            // Date (local) del lunes de la semana mostrada
    dia: null,              // 'YYYY-MM-DD' elegido
    cargado: false,
  };

  const pad = (n) => String(n).padStart(2, '0');
  const iso = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const mensaje = (e) => {
    const m = String(e?.message || e || '');
    const k = Object.keys(MENSAJES).find((c) => m.includes(c));
    return k ? MENSAJES[k] : traducirError(e).message;
  };
  const lunesDe = (d) => { const x = new Date(d.getFullYear(), d.getMonth(), d.getDate()); x.setDate(x.getDate() - ((x.getDay() + 6) % 7)); return x; };
  const sumarDias = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
  const inicioTS = (dia, h) => new Date(`${dia}T${pad(h)}:00:00${TZ}`);
  const hora = (iso_) => new Date(iso_).toLocaleTimeString('es-UY', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Montevideo' });
  const fechaLarga = (iso_) => new Date(iso_).toLocaleDateString('es-UY', { weekday: 'short', day: '2-digit', month: '2-digit', timeZone: 'America/Montevideo' });
  const esPersonal = () => typeof apruebaReservas === 'function' && apruebaReservas();

  async function cargar() {
    if (!sb) return;
    const desde = new Date(); desde.setDate(desde.getDate() - 1);
    const consultas = [
      sb.from('config_reservas').select('*').maybeSingle(),
      sb.from('v_equipos_reservables').select('*').order('nombre'),
      sb.from('v_turnos_ocupados').select('*').gte('fin', desde.toISOString()),
      sb.from('v_reservas').select('*').eq('solicitante_id', estado.usuario?.id || '').order('inicio', { ascending: false }).limit(60),
    ];
    if (esPersonal()) consultas.push(sb.from('v_reservas').select('*').in('estado', ['pendiente', 'confirmada']).gte('fin', desde.toISOString()).order('inicio'));
    const [cfg, eq, oc, mias, todas] = await Promise.all(consultas);
    const falla = [cfg, eq, oc, mias, todas].find((r) => r?.error);
    if (falla) throw new Error(/relation|does not exist|schema cache/i.test(falla.error.message)
      ? 'Falta aplicar la migración de reservas (12-reservas.sql).' : falla.error.message);
    if (cfg.data) R.cfg = cfg.data;
    R.equipos = eq.data || [];
    R.ocupados = oc.data || [];
    R.mias = mias.data || [];
    R.todas = todas?.data || [];
    R.cargado = true;
    if (!R.lunes) {
      R.lunes = lunesDe(new Date());
      // Si hoy ya cerró el laboratorio, arrancar desde mañana.
      const ahora = new Date();
      R.dia = proximoHabil(iso(ahora.getHours() >= R.cfg.hora_cierre - 1 ? sumarDias(ahora, 1) : ahora));
      R.lunes = lunesDe(new Date(`${R.dia}T12:00:00`));
    }
  }

  function proximoHabil(desdeISO) {
    let d = new Date(`${desdeISO}T12:00:00`);
    for (let i = 0; i < 14; i++) {
      const dow = ((d.getDay() + 6) % 7) + 1;
      if (R.cfg.dias_habiles.includes(dow)) return iso(d);
      d = sumarDias(d, 1);
    }
    return desdeISO;
  }

  // ¿Está ocupado el tramo [ini, fin) del recurso elegido?
  const recursoDe = (o) => (o.tipo === 'espacio' ? 'espacio' : String(o.equipo_id));
  function ocupacion(ini, fin) {
    return R.ocupados.find((o) => recursoDe(o) === R.recurso && new Date(o.inicio) < fin && new Date(o.fin) > ini);
  }

  function dibujar() {
    const raiz = $('#reservas-raiz');
    if (!raiz) return;
    if (!R.cargado) { raiz.innerHTML = '<p class="py-10 text-center text-sm text-slate-500">Cargando reservas…</p>'; return; }
    const hoy = iso(new Date());
    const dias = [...Array(7)].map((_, i) => sumarDias(R.lunes, i)).filter((d) => R.cfg.dias_habiles.includes(((d.getDay() + 6) % 7) + 1));
    const nomRecurso = R.recurso === 'espacio' ? 'Laboratorio' : (R.equipos.find((e) => String(e.id) === R.recurso)?.nombre || 'Equipo');
    const pendientes = R.todas.filter((r) => r.estado === 'pendiente' && r.solicitante_id !== estado.usuario?.id);
    const ahora = new Date();

    let slots = '';
    for (let h = R.cfg.hora_apertura; h < R.cfg.hora_cierre; h++) {
      const ini = inicioTS(R.dia, h), fin = inicioTS(R.dia, h + 1);
      const oc = ocupacion(ini, fin);
      const pasado = ini < ahora;
      const rotulo = `${pad(h)}:00 – ${pad(h + 1)}:00`;
      if (oc) {
        const mia = oc.es_mia;
        slots += `<li class="flex items-center justify-between rounded-lg border px-3 py-2.5 text-sm ${mia ? 'border-marca-300 bg-marca-50 text-marca-800' : 'border-slate-200 bg-slate-100 text-slate-500'}">
          <span class="font-medium">${rotulo}</span>
          <span class="text-xs font-semibold">${mia ? 'Tuya' : 'Ocupado'} · ${oc.estado === 'pendiente' ? 'pendiente' : 'confirmado'}</span></li>`;
      } else if (pasado) {
        slots += `<li class="flex items-center justify-between rounded-lg border border-slate-100 px-3 py-2.5 text-sm text-slate-300"><span>${rotulo}</span><span class="text-xs">pasó</span></li>`;
      } else {
        slots += `<li><button type="button" data-reservar="${h}" class="flex w-full items-center justify-between rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2.5 text-left text-sm text-emerald-800 hover:bg-emerald-100">
          <span class="font-medium">${rotulo}</span><span class="text-xs font-semibold">Libre · reservar</span></button></li>`;
      }
    }

    const filaReserva = (r, conSolicitante) => {
      const e = ESTADO[r.estado] || ESTADO.pendiente;
      const futura = new Date(r.fin) > ahora && ['pendiente', 'confirmada'].includes(r.estado);
      const puedeCancelar = futura && (esPersonal() || new Date(r.inicio) > ahora);
      return `<li class="rounded-xl border border-slate-200 bg-superficie p-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <p class="text-sm font-semibold">${esc(r.tipo === 'espacio' ? 'Laboratorio' : (r.equipo_nombre || 'Equipo'))}
            <span class="font-normal text-slate-500">· ${esc(fechaLarga(r.inicio))} ${esc(hora(r.inicio))}–${esc(hora(r.fin))}</span></p>
          <span class="rounded-full px-2 py-0.5 text-xs font-semibold ring-1 ${e.cls}">${e.texto}</span>
        </div>
        <p class="mt-1 text-sm text-slate-600">${esc(r.motivo)}${conSolicitante ? ` <span class="text-slate-400">· ${esc(r.solicitante)}</span>` : ''}</p>
        ${r.motivo_resolucion ? `<p class="mt-0.5 text-xs text-slate-500">Motivo: ${esc(r.motivo_resolucion)}</p>` : ''}
        <div class="mt-2 flex flex-wrap gap-2">
          ${conSolicitante && r.estado === 'pendiente' && r.solicitante_id !== estado.usuario?.id ? `
            <button type="button" data-aprobar="${r.id}" class="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white">Aprobar</button>
            <button type="button" data-rechazar="${r.id}" class="rounded-lg border border-red-300 px-3 py-1.5 text-xs font-semibold text-red-700">Rechazar</button>` : ''}
          ${puedeCancelar ? `<button type="button" data-cancelar="${r.id}" class="rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-semibold text-slate-700">Cancelar reserva</button>` : ''}
        </div></li>`;
    };

    raiz.innerHTML = `
      <div class="mb-4 flex flex-wrap items-end justify-between gap-3">
        <div><h2 class="text-xl font-semibold text-slate-800">Reservas</h2>
          <p class="text-sm text-slate-500">Turnos de 1 hora. ${esPersonal() ? 'Las tuyas quedan confirmadas.' : 'Un administrador las confirma.'}</p></div>
        <label class="text-sm"><span class="mb-1 block text-xs font-medium text-slate-500">¿Qué querés reservar?</span>
          <select id="res-recurso" class="rounded-lg border border-slate-300 bg-superficie px-3 py-2 text-sm">
            <option value="espacio" ${R.recurso === 'espacio' ? 'selected' : ''}>Laboratorio (turno de 1 h)</option>
            ${R.equipos.map((e) => `<option value="${e.id}" ${R.recurso === String(e.id) ? 'selected' : ''}>${esc(e.nombre)} · ${esc(e.codigo_serie)}</option>`).join('')}
          </select></label>
      </div>

      ${pendientes.length && esPersonal() ? `
      <section class="mb-5"><h3 class="mb-2 text-sm font-semibold text-amber-800">Pendientes de aprobación (${pendientes.length})</h3>
        <ul class="grid gap-2 md:grid-cols-2">${pendientes.map((r) => filaReserva(r, true)).join('')}</ul></section>` : ''}

      <section class="mb-6 rounded-xl border border-slate-200 bg-superficie p-3">
        <div class="mb-3 flex items-center justify-between gap-2">
          <button type="button" data-semana="-1" class="rounded-lg border border-slate-300 px-3 py-1.5 text-sm" aria-label="Semana anterior">‹</button>
          <p class="text-sm font-semibold text-slate-700">${esc(nomRecurso)} · semana del ${pad(R.lunes.getDate())}/${pad(R.lunes.getMonth() + 1)}</p>
          <button type="button" data-semana="1" class="rounded-lg border border-slate-300 px-3 py-1.5 text-sm" aria-label="Semana siguiente">›</button>
        </div>
        <div class="mb-3 flex gap-1 overflow-x-auto">
          ${dias.map((d) => { const k = iso(d); const on = k === R.dia; const dow = (d.getDay() + 6) % 7;
            return `<button type="button" data-dia="${k}" class="min-w-[3.2rem] flex-1 rounded-lg px-2 py-2 text-center text-xs font-semibold ${on ? 'bg-marca-500 text-white' : 'border border-slate-200 text-slate-600'}">
              ${DIAS[dow]}<span class="block text-sm font-bold">${d.getDate()}</span>${k === hoy ? '<span class="block text-[10px] font-medium">hoy</span>' : ''}</button>`; }).join('')}
        </div>
        <ul class="grid gap-1.5 sm:grid-cols-2">${slots}</ul>
      </section>

      <section><h3 class="mb-2 text-sm font-semibold text-slate-700">Mis reservas</h3>
        ${R.mias.length ? `<ul class="grid gap-2 md:grid-cols-2">${R.mias.map((r) => filaReserva(r, false)).join('')}</ul>`
          : '<p class="rounded-xl border border-dashed border-slate-300 p-4 text-center text-sm text-slate-500">Todavía no hiciste reservas.</p>'}</section>

      ${esPersonal() ? `<section class="mt-6"><h3 class="mb-2 text-sm font-semibold text-slate-700">Próximas reservas confirmadas</h3>
        ${R.todas.filter((r) => r.estado === 'confirmada').length
          ? `<ul class="grid gap-2 md:grid-cols-2">${R.todas.filter((r) => r.estado === 'confirmada').map((r) => filaReserva(r, true)).join('')}</ul>`
          : '<p class="text-sm text-slate-500">No hay reservas confirmadas.</p>'}</section>` : ''}`;
  }

  // ---------- Diálogos ----------
  function dialogo(html) {
    const d = document.createElement('dialog');
    d.className = 'w-[min(26rem,calc(100vw-2rem))] rounded-2xl border-0 bg-superficie p-5 text-slate-800 shadow-xl';
    d.innerHTML = html;
    document.body.append(d);
    d.addEventListener('close', () => d.remove());
    d.showModal();
    return d;
  }

  function pedirReserva(h) {
    const esEquipo = R.recurso !== 'espacio';
    // Máximo de horas seguidas libres desde h, sin pasar el cierre.
    let max = 0;
    for (let k = h; k < R.cfg.hora_cierre && max < 8; k++) {
      if (ocupacion(inicioTS(R.dia, k), inicioTS(R.dia, k + 1))) break;
      max++;
    }
    const nom = esEquipo ? R.equipos.find((e) => String(e.id) === R.recurso)?.nombre : 'Laboratorio';
    const d = dialogo(`
      <h3 class="mb-1 text-lg font-semibold">Reservar ${esc(nom)}</h3>
      <p class="mb-3 text-sm text-slate-500">${esc(fechaLarga(inicioTS(R.dia, h)))} desde las ${pad(h)}:00</p>
      <form method="dialog" id="f-res" class="grid gap-3">
        ${esEquipo ? `<label class="text-sm">Duración<select name="horas" class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2">
          ${[...Array(max)].map((_, i) => `<option value="${i + 1}">${i + 1} hora${i ? 's' : ''} (hasta las ${pad(h + i + 1)}:00)</option>`).join('')}</select></label>` : '<p class="text-sm">Duración: 1 hora</p>'}
        <label class="text-sm">Motivo o práctica
          <textarea name="motivo" required rows="2" maxlength="200" class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2" placeholder="Ej.: práctica de picking, grupo 3"></textarea></label>
        <p id="res-error" class="hidden text-sm font-medium text-red-700"></p>
        <div class="flex justify-end gap-2">
          <button type="button" data-cerrar class="rounded-lg border border-slate-300 px-4 py-2 text-sm">Cancelar</button>
          <button type="submit" class="rounded-lg bg-marca-500 px-4 py-2 text-sm font-semibold text-white">${esPersonal() ? 'Reservar' : 'Pedir reserva'}</button>
        </div>
      </form>`);
    d.querySelector('[data-cerrar]').onclick = () => d.close();
    d.querySelector('#f-res').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const f = new FormData(ev.currentTarget);
      const btn = ev.submitter || d.querySelector('[type=submit]'); btn.disabled = true;
      const { error } = await sb.rpc('crear_reserva', {
        p_tipo: esEquipo ? 'equipo' : 'espacio',
        p_equipo_id: esEquipo ? Number(R.recurso) : null,
        p_inicio: inicioTS(R.dia, h).toISOString(),
        p_horas: esEquipo ? Number(f.get('horas')) : 1,
        p_motivo: String(f.get('motivo') || ''),
      });
      if (error) {
        const e = d.querySelector('#res-error'); e.textContent = mensaje(error); e.classList.remove('hidden');
        btn.disabled = false;
        if (/TURNO_OCUPADO/.test(error.message)) refrescar();
        return;
      }
      d.close();
      toast(esPersonal() ? 'Reserva confirmada.' : 'Pedido enviado: un administrador la va a confirmar.');
      refrescar();
    });
  }

  function pedirMotivoRechazo(id) {
    const d = dialogo(`
      <h3 class="mb-2 text-lg font-semibold">Rechazar reserva</h3>
      <form method="dialog" id="f-rech" class="grid gap-3">
        <label class="text-sm">Motivo<textarea name="motivo" required rows="2" maxlength="200" class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2"></textarea></label>
        <div class="flex justify-end gap-2">
          <button type="button" data-cerrar class="rounded-lg border border-slate-300 px-4 py-2 text-sm">Volver</button>
          <button type="submit" class="rounded-lg bg-red-600 px-4 py-2 text-sm font-semibold text-white">Rechazar</button>
        </div></form>`);
    d.querySelector('[data-cerrar]').onclick = () => d.close();
    d.querySelector('#f-rech').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const { error } = await sb.rpc('resolver_reserva', { p_id: id, p_aprobar: false, p_motivo: String(new FormData(ev.currentTarget).get('motivo') || '') });
      d.close();
      if (error) toast(mensaje(error)); else toast('Reserva rechazada.');
      refrescar();
    });
  }

  async function refrescar() {
    try { await cargar(); } catch (e) { toast(mensaje(e)); R.cargado = true; }
    dibujar();
  }

  // ---------- Eventos ----------
  document.addEventListener('click', async (ev) => {
    const t = ev.target.closest('[data-reservar],[data-dia],[data-semana],[data-aprobar],[data-rechazar],[data-cancelar]');
    if (!t || !t.closest('#reservas-raiz')) return;
    if (t.dataset.reservar) return pedirReserva(Number(t.dataset.reservar));
    if (t.dataset.dia) { R.dia = t.dataset.dia; return dibujar(); }
    if (t.dataset.semana) {
      R.lunes = sumarDias(R.lunes, 7 * Number(t.dataset.semana));
      R.dia = proximoHabil(iso(R.lunes));
      return dibujar();
    }
    if (t.dataset.aprobar) {
      t.disabled = true;
      const { error } = await sb.rpc('resolver_reserva', { p_id: Number(t.dataset.aprobar), p_aprobar: true });
      toast(error ? mensaje(error) : 'Reserva aprobada.');
      return refrescar();
    }
    if (t.dataset.rechazar) return pedirMotivoRechazo(Number(t.dataset.rechazar));
    if (t.dataset.cancelar) {
      if (!confirm('¿Cancelar esta reserva?')) return;
      const { error } = await sb.rpc('cancelar_reserva', { p_id: Number(t.dataset.cancelar) });
      toast(error ? mensaje(error) : 'Reserva cancelada.');
      return refrescar();
    }
  });
  document.addEventListener('change', (ev) => {
    if (ev.target.id === 'res-recurso') { R.recurso = ev.target.value; dibujar(); }
  });

  // Se actualiza al entrar a la pestaña y cada minuto mientras está abierta.
  const alMostrar = () => {
    if (location.hash.slice(1) === 'reservas' || (typeof soloReservas === 'function' && soloReservas() && sesionActiva)) refrescar();
  };
  window.addEventListener('hashchange', alMostrar);
  setInterval(() => { if (document.visibilityState === 'visible' && !document.querySelector('dialog[open]') && $('[data-vista="reservas"]:not(.hidden)')) refrescar(); }, 60000);
  window.cargarReservas = refrescar;
  // reservas.js carga después de app.js: si la sesión ya estaba lista, arrancar ahora.
  if (sesionActiva) alMostrar();
})();
