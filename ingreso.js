// LabHub — Ingreso por código de un solo uso (correo institucional), con Turnstile opcional.
// La sesión resultante la toma app.js por el evento SIGNED_IN, igual que el ingreso con contraseña.
(() => {
  if (!sb) return;
  const forma = $('#form-codigo'), login = $('#form-login');
  const error = (m) => { const e = $('#cod-error'); e.textContent = m || ''; e.classList.toggle('hidden', !m); };
  const DOMINIO = /^[^@\s]+@(estudiantes\.)?utec\.edu\.uy$/i;
  let token = null, widget = null, correo = '';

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
    login.classList.toggle('hidden', codigo);
    forma.classList.toggle('hidden', !codigo);
    error('');
    if (codigo) { cargarTurnstile(); $('#cod-email').value ||= $('#l-email').value.trim(); }
  }
  window.mostrarIngresoCodigo = () => modo(true);
  modo(true);   // por defecto se entra con código; la contraseña queda para el administrador
  $('#btn-modo-codigo').addEventListener('click', () => modo(true));
  $('#btn-modo-clave').addEventListener('click', () => modo(false));

  forma.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    correo = $('#cod-email').value.trim().toLowerCase();
    if (!DOMINIO.test(correo)) return error('Usá tu correo @utec.edu.uy o @estudiantes.utec.edu.uy.');
    if ((window.CONFIG || {}).TURNSTILE_SITEKEY && !token) return error('Esperá un instante a que termine la verificación de seguridad.');
    const btn = $('#cod-enviar'); btn.disabled = true; error('');
    const { error: e } = await sb.auth.signInWithOtp({ email: correo, options: { shouldCreateUser: true, captchaToken: token || undefined } });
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
