// LabHub — Ingreso por código de un solo uso (correo institucional), con Turnstile opcional.
// La sesión resultante la toma app.js por el evento SIGNED_IN, igual que el ingreso con contraseña.
(() => {
  if (!sb) return;
  const forma = $('#form-codigo'), login = $('#form-login');
  const error = (m) => { const e = $('#cod-error'); e.textContent = m || ''; e.classList.toggle('hidden', !m); };
  const DOMINIO = /^[^@\s]+@(estudiantes\.)?utec\.edu\.uy$/i;
  let token = null, widget = null, correo = '';

  // ---- Elegir laboratorio (paso previo al ingreso) ----
  const LAB_POR_DEFECTO = [{ id: 'logistica', nombre: 'Laboratorio de Logística', subtitulo: 'ITRSO · UTEC' }];
  const esc = (t) => String(t ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  window.LABS = LAB_POR_DEFECTO;
  window.LAB = null;
  window.nombreLab = (id) => (window.LABS.find((l) => l.id === id) || {}).nombre || '';
  async function cargarLabs() {
    try {
      const { data, error: e } = await sb.from('laboratorios').select('id,nombre,subtitulo,orden').eq('activo', true).order('orden');
      if (!e && data && data.length) window.LABS = data;
    } catch (e) { /* sin la migración: queda el laboratorio por defecto */ }
    dibujarLabs();
  }
  function dibujarLabs() {
    $('#lab-lista').innerHTML = window.LABS.map((l) => `
      <button type="button" data-lab="${esc(l.id)}" class="lab-card">
        <img src="icons/carrera-ilog.png" alt="" width="44" height="44" class="h-11 w-11 shrink-0 rounded-full">
        <span class="min-w-0 text-left"><strong class="block">${esc(l.nombre)}</strong><span class="block text-xs text-slate-500">${esc(l.subtitulo || '')}</span></span>
        <svg class="ml-auto h-5 w-5 shrink-0 text-slate-400" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M9 5l7 7-7 7"/></svg>
      </button>`).join('');
  }
  function elegirLab(lab) {
    window.LAB = lab;
    try { localStorage.setItem('lab', lab.id); } catch (e) { /* sin almacenamiento */ }
    $('#lab-elegido').textContent = lab.nombre;
    $('#paso-lab').classList.add('hidden');
    $('#barra-lab').classList.replace('hidden', 'flex');
    modo(true);
  }
  window.mostrarElegirLab = () => {
    $('#paso-lab').classList.remove('hidden');
    $('#barra-lab').classList.replace('flex', 'hidden');
    forma.classList.add('hidden'); login.classList.add('hidden');
    error('');
  };
  $('#lab-lista').addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-lab]'); if (!b) return;
    const lab = window.LABS.find((l) => l.id === b.dataset.lab); if (lab) elegirLab(lab);
  });
  $('#btn-cambiar-lab').addEventListener('click', () => window.mostrarElegirLab());

  function cargarTurnstile() {
    const clave = (window.CONFIG || {}).TURNSTILE_SITEKEY;
    if (!clave || widget !== null) return;
    const montar = () => { widget = window.turnstile.render('#cod-captcha', { sitekey: clave, language: 'es',
      callback: (t) => { token = t; }, 'expired-callback': () => { token = null; }, 'error-callback': () => { token = null; } }); };
    if (window.turnstile) return montar();
    const s = document.createElement('script');
    s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    s.async = true; s.onload = montar; document.head.append(s);
  }
  const renovar = () => { token = null; if (widget !== null && window.turnstile) window.turnstile.reset(widget); };

  function modo(codigo) {
    if (!window.LAB) return window.mostrarElegirLab();
    login.classList.toggle('hidden', codigo);
    forma.classList.toggle('hidden', !codigo);
    error('');
    if (codigo) { cargarTurnstile(); $('#cod-email').value ||= $('#l-email').value.trim(); }
  }
  window.mostrarIngresoCodigo = () => { if (window.LAB) { $('#paso-lab').classList.add('hidden'); modo(true); } };
  window.mostrarElegirLab();   // primero se elige el laboratorio; después se entra con código (la contraseña es solo del administrador)
  cargarLabs();
  $('#btn-modo-codigo').addEventListener('click', () => modo(true));
  $('#btn-modo-clave').addEventListener('click', () => modo(false));

  forma.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    correo = $('#cod-email').value.trim().toLowerCase();
    if (!DOMINIO.test(correo)) return error('Usá tu correo @utec.edu.uy o @estudiantes.utec.edu.uy.');
    if ((window.CONFIG || {}).TURNSTILE_SITEKEY && !token) return error('Esperá un instante a que termine la verificación de seguridad.');
    const btn = $('#cod-enviar'); btn.disabled = true; error('');
    const { error: e } = await sb.auth.signInWithOtp({ email: correo, options: { shouldCreateUser: true, captchaToken: token || undefined, data: { laboratorio: (window.LAB || {}).id || 'logistica' } } });
    renovar(); btn.disabled = false;
    if (e) return error(/rate limit|seconds/i.test(e.message) ? 'Pediste muchos códigos seguidos. Esperá un minuto y probá de nuevo.' : /captcha/i.test(e.message) ? 'No se pudo verificar la seguridad. Recargá la página y probá de nuevo.' : 'No se pudo enviar el código. Revisá el correo y probá de nuevo.');
    $('#cod-paso1').classList.add('hidden'); $('#cod-paso2').classList.remove('hidden');
    $('#cod-aviso').textContent = `Te enviamos un código a ${correo}. Revisá también la carpeta de spam.`;
    $('#cod-codigo').focus();
  });

  $('#cod-verificar').addEventListener('click', async () => {
    const codigo = $('#cod-codigo').value.trim();
    if (!codigo) return error('Escribí el código que te llegó.');
    const btn = $('#cod-verificar'); btn.disabled = true; error('');
    const { error: e } = await sb.auth.verifyOtp({ email: correo, token: codigo, type: 'email' });
    btn.disabled = false;
    if (e) return error('El código no es correcto o venció. Pedí uno nuevo.');
    $('#cod-codigo').value = '';   // app.js entra por el evento SIGNED_IN
  });
  $('#cod-codigo').addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); $('#cod-verificar').click(); } });
})();
