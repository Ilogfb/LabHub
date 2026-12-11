-- =====================================================================
--  LabHub — Roles al estilo TAB, usuarios previstos y módulo de reservas
--  Ejecutar después de 11-roles.sql. Se puede repetir.
--
--  Roles (perfiles.rol):
--  Orden de los roles (de más a menos permisos):
--  - admin       → encargado del laboratorio: todo, incluida la gestión de usuarios y roles.
--                  Es el único que ingresa con usuario y contraseña (los demás, con código por correo).
--  - asistente   → opera el inventario y préstamos, ve el personal y aprueba/rechaza reservas.
--  - becario     → opera el inventario y préstamos; no aprueba reservas ni gestiona usuarios.
--  - colaborador → @utec.edu.uy (rol por defecto de ese dominio): reserva turnos y equipos.
--  - docente     → @utec.edu.uy: reserva turnos y equipos (se asigna a mano o con usuarios_previstos).
--  - estudiante  → @estudiantes.utec.edu.uy: reserva turnos y equipos.
--  Un rol nuevo se suma en ROLES_VALIDOS (marcado abajo) y en ROLES de app.js.
--  Migración: operador → becario (conserva lo que podía hacer), invitado → estudiante.
--  El administrador se asigna a mano (richard.castro@utec.edu.uy) y el asistente se asciende desde la app.
--  Colaboradores, docentes y estudiantes NO ven inventario, precios ni historial: solo reservas.
--
--  Reservas: turnos de 1 hora del laboratorio (tipo 'espacio') o de un equipo
--  (tipo 'equipo', 1 a 8 horas seguidas). La base impide dos reservas del mismo
--  recurso en el mismo horario. Las de colaboradores/estudiantes quedan pendientes
--  hasta que las aprueba el administrador o el asistente (nunca la propia persona).
-- =====================================================================

create extension if not exists btree_gist;

-- 1. Roles ------------------------------------------------------------
alter table public.perfiles drop constraint if exists perfiles_rol_check;
update public.perfiles set rol = 'becario' where rol = 'operador';
update public.perfiles set rol = 'estudiante' where rol = 'invitado';
alter table public.perfiles alter column rol set default 'estudiante';
alter table public.perfiles add constraint perfiles_rol_check
  check (rol in ('admin', 'asistente', 'becario', 'colaborador', 'docente', 'estudiante'));   -- ROLES_VALIDOS

-- Personal = quien trabaja con el inventario (administrador, asistente y becario).
create or replace function public.mi_rol()
returns text language sql stable security definer set search_path = public as $$
  select case when p.activo then p.rol else 'inactivo' end from public.perfiles p where p.id = auth.uid()
$$;
create or replace function public.es_admin()
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce(public.mi_rol() = 'admin', false)
$$;
-- Operar (movimientos, préstamos): administrador, asistente y becario.
create or replace function public.puede_operar()
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce(public.mi_rol() in ('admin', 'asistente', 'becario'), false)
$$;
-- Aprobar o rechazar reservas y cancelar las de otras personas: administrador y asistente.
create or replace function public.aprueba_reservas()
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce(public.mi_rol() in ('admin', 'asistente'), false)
$$;
-- Las políticas de inventario ya existentes usan usuario_activo(): ahora significa "personal".
create or replace function public.usuario_activo()
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce(public.mi_rol() in ('admin', 'asistente', 'becario'), false)
$$;
-- Cualquier cuenta activa (incluye docentes y estudiantes).
create or replace function public.cuenta_activa()
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce(public.mi_rol() in ('admin', 'asistente', 'becario', 'colaborador', 'docente', 'estudiante'), false)
$$;
revoke execute on function public.mi_rol(), public.es_admin(), public.puede_operar(),
  public.usuario_activo(), public.cuenta_activa(), public.aprueba_reservas() from public, anon;
grant execute on function public.mi_rol(), public.es_admin(), public.puede_operar(),
  public.usuario_activo(), public.cuenta_activa(), public.aprueba_reservas() to authenticated;

-- Los nombres y correos solo los ve el personal (cada quien ve el suyo).
drop policy if exists "perfiles_leer" on public.perfiles;
create policy "perfiles_leer" on public.perfiles for select to authenticated
  using (id = auth.uid() or public.usuario_activo());

-- Las políticas de 11-roles.sql que usan es_admin() (altas y ediciones del catálogo) quedan solo para el administrador.

-- 2. Usuarios previstos y alta con dominio institucional ----------------
create table if not exists public.usuarios_previstos (
  email      text primary key check (email = lower(email)),
  nombre     text,
  rol        text not null check (rol in ('admin', 'asistente', 'becario', 'colaborador', 'docente', 'estudiante')),
  creado_en  timestamptz not null default now()
);
alter table public.usuarios_previstos enable row level security;
drop policy if exists "previstos_gestion" on public.usuarios_previstos;
create policy "previstos_gestion" on public.usuarios_previstos for all to authenticated
  using (public.es_admin()) with check (public.es_admin());
revoke all on public.usuarios_previstos from anon, authenticated;
grant select, insert, update, delete on public.usuarios_previstos to authenticated;

create or replace function public.crear_perfil()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  correo text := lower(new.email);
  rol_inicial text;
  nombre_inicial text := nullif(trim(new.raw_user_meta_data ->> 'nombre'), '');
  previo public.usuarios_previstos%rowtype;
begin
  if tg_op = 'UPDATE' then
    update public.perfiles set email = correo where id = new.id;
    return new;
  end if;

  if correo like '%@estudiantes.utec.edu.uy' then rol_inicial := 'estudiante';
  elsif correo like '%@utec.edu.uy' then rol_inicial := 'colaborador';
  else raise exception 'Solo se permiten correos institucionales de UTEC';
  end if;

  select * into previo from public.usuarios_previstos where email = correo;
  if found then
    rol_inicial := previo.rol;
    nombre_inicial := coalesce(previo.nombre, nombre_inicial);
    delete from public.usuarios_previstos where email = correo;
  end if;

  insert into public.perfiles (id, email, nombre, rol)
  values (new.id, correo, nombre_inicial, rol_inicial)
  on conflict (id) do update set email = excluded.email;
  return new;
end;
$$;

-- 3. Gestión de usuarios: solo administradores ------------------------
create or replace function public.cambiar_rol(p_usuario uuid, p_rol text)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not public.es_admin() then raise exception 'SOLO_ADMIN'; end if;
  if p_rol not in ('admin', 'asistente', 'becario', 'colaborador', 'docente', 'estudiante') then raise exception 'ROL_INVALIDO'; end if;   -- ROLES_VALIDOS
  if p_rol <> 'admin' and exists (select 1 from public.perfiles where id = p_usuario and rol = 'admin')
     and (select count(*) from public.perfiles where rol = 'admin' and activo) <= 1 then
    raise exception 'ULTIMO_ADMIN';
  end if;
  update public.perfiles set rol = p_rol where id = p_usuario;
  if not found then raise exception 'NO_EXISTE'; end if;
end;
$$;
-- activar_usuario (11-roles.sql) ya es solo para administradores.

-- 4. Reservas ------------------------------------------------------------
create table if not exists public.config_reservas (
  id               boolean primary key default true check (id),
  hora_apertura    int not null default 8  check (hora_apertura between 0 and 23),
  hora_cierre      int not null default 20 check (hora_cierre between 1 and 24),
  dias_habiles     int[] not null default '{1,2,3,4,5}',   -- 1 = lunes … 7 = domingo
  anticipacion_dias int not null default 60,
  check (hora_cierre > hora_apertura)
);
insert into public.config_reservas (id) values (true) on conflict do nothing;
alter table public.config_reservas enable row level security;
drop policy if exists "config_leer" on public.config_reservas;
drop policy if exists "config_admin" on public.config_reservas;
create policy "config_leer"  on public.config_reservas for select to authenticated using (public.cuenta_activa());
create policy "config_admin" on public.config_reservas for update to authenticated
  using (public.es_admin()) with check (public.es_admin());
revoke all on public.config_reservas from anon, authenticated;
grant select on public.config_reservas to authenticated;
grant update on public.config_reservas to authenticated;

create table if not exists public.reservas (
  id              bigint generated by default as identity primary key,
  tipo            text not null check (tipo in ('espacio', 'equipo')),
  equipo_id       bigint references public.equipos(id) on delete restrict,
  inicio          timestamptz not null,
  fin             timestamptz not null,
  motivo          text not null,
  solicitante_id  uuid not null references public.perfiles(id) on delete cascade,
  estado          text not null default 'pendiente'
                  check (estado in ('pendiente', 'confirmada', 'rechazada', 'cancelada')),
  resuelto_por    uuid references public.perfiles(id) on delete set null,
  resuelto_en     timestamptz,
  motivo_resolucion text,
  gcal_event_id   text,
  creado_en       timestamptz not null default now(),
  -- Recurso reservado: el laboratorio o un equipo concreto.
  recurso         text generated always as (case when tipo = 'espacio' then 'espacio' else 'equipo:' || equipo_id end) stored,
  check ((tipo = 'espacio' and equipo_id is null) or (tipo = 'equipo' and equipo_id is not null)),
  check (fin > inicio),
  check (date_trunc('hour', inicio) = inicio and date_trunc('hour', fin) = fin),
  check (tipo = 'equipo' and fin - inicio <= interval '8 hours' or tipo = 'espacio' and fin - inicio = interval '1 hour'),
  -- Dos reservas vivas del mismo recurso no pueden solaparse.
  constraint reservas_sin_solape exclude using gist (recurso with =, tstzrange(inicio, fin) with &&)
    where (estado in ('pendiente', 'confirmada'))
);
create index if not exists reservas_solicitante_idx on public.reservas (solicitante_id, inicio desc);
create index if not exists reservas_pendientes_idx  on public.reservas (inicio) where estado = 'pendiente';

alter table public.reservas enable row level security;
drop policy if exists "reservas_leer" on public.reservas;
create policy "reservas_leer" on public.reservas for select to authenticated
  using (solicitante_id = auth.uid() or public.usuario_activo());
-- Sin insert/update/delete directos: todo pasa por las funciones de abajo.
revoke all on public.reservas from anon, authenticated;
grant select on public.reservas to authenticated;

-- Ocupación sin datos personales (para mostrar el calendario a cualquier cuenta).
create or replace view public.v_turnos_ocupados as
  select r.id, r.tipo, r.equipo_id, r.inicio, r.fin, r.estado,
         (r.solicitante_id = auth.uid()) as es_mia
    from public.reservas r
   where r.estado in ('pendiente', 'confirmada') and public.cuenta_activa();
revoke all on public.v_turnos_ocupados from anon;
grant select on public.v_turnos_ocupados to authenticated;

-- Equipos que se pueden reservar, sin precios ni observaciones internas.
create or replace view public.v_equipos_reservables as
  select e.id, e.codigo_serie, e.nombre, e.categoria, e.marca_modelo, e.ubicacion, e.estado
    from public.equipos e
   where e.conjunto_id is null and e.estado <> 'En mantenimiento' and public.cuenta_activa();
revoke all on public.v_equipos_reservables from anon;
grant select on public.v_equipos_reservables to authenticated;

-- Reservas con el nombre de quien las pidió (solo administradores ven las ajenas).
create or replace view public.v_reservas
with (security_invoker = true) as
  select r.*, e.nombre as equipo_nombre, e.codigo_serie as equipo_codigo,
         coalesce(nullif(p.nombre, ''), p.email) as solicitante,
         p.rol as solicitante_rol,
         coalesce(nullif(a.nombre, ''), a.email) as resuelto_por_nombre
    from public.reservas r
    join public.perfiles p on p.id = r.solicitante_id
    left join public.perfiles a on a.id = r.resuelto_por
    left join public.equipos e on e.id = r.equipo_id;
revoke all on public.v_reservas from anon;
grant select on public.v_reservas to authenticated;

-- Crear una reserva. Administrador y asistente: queda confirmada. Los demás roles: pendiente.
create or replace function public.crear_reserva(p_tipo text, p_equipo_id bigint, p_inicio timestamptz, p_horas int, p_motivo text)
returns bigint language plpgsql security definer set search_path = public as $$
declare
  cfg public.config_reservas%rowtype;
  fin_ts timestamptz;
  local_ini timestamp;
  local_fin timestamp;
  nuevo bigint;
  directa boolean := public.aprueba_reservas();
begin
  if not public.cuenta_activa() then raise exception 'SIN_PERMISO'; end if;
  if p_tipo not in ('espacio', 'equipo') then raise exception 'TIPO_INVALIDO'; end if;
  if coalesce(length(trim(p_motivo)), 0) = 0 then raise exception 'FALTA_MOTIVO'; end if;
  if p_tipo = 'espacio' then p_horas := 1; p_equipo_id := null; end if;
  if p_horas is null or p_horas < 1 or p_horas > 8 then raise exception 'HORAS_INVALIDAS'; end if;
  if p_tipo = 'equipo' and not exists (
       select 1 from public.equipos where id = p_equipo_id and conjunto_id is null and estado <> 'En mantenimiento'
     ) then raise exception 'EQUIPO_NO_RESERVABLE'; end if;

  select * into cfg from public.config_reservas;
  fin_ts := p_inicio + make_interval(hours => p_horas);
  local_ini := p_inicio at time zone 'America/Montevideo';
  local_fin := fin_ts   at time zone 'America/Montevideo';

  if p_inicio < now() then raise exception 'EN_EL_PASADO'; end if;
  if p_inicio > now() + make_interval(days => cfg.anticipacion_dias) then raise exception 'MUY_LEJOS'; end if;
  if not (extract(isodow from local_ini)::int = any(cfg.dias_habiles)) then raise exception 'DIA_NO_HABIL'; end if;
  if local_ini::date <> local_fin::date and local_fin::time <> '00:00' then raise exception 'FUERA_DE_HORARIO'; end if;
  if extract(hour from local_ini) < cfg.hora_apertura
     or (local_fin::date = local_ini::date and extract(hour from local_fin) + extract(minute from local_fin) / 60 > cfg.hora_cierre)
     or (local_fin::date > local_ini::date and cfg.hora_cierre < 24) then
    raise exception 'FUERA_DE_HORARIO';
  end if;

  begin
    insert into public.reservas (tipo, equipo_id, inicio, fin, motivo, solicitante_id, estado, resuelto_por, resuelto_en)
    values (p_tipo, p_equipo_id, p_inicio, fin_ts, trim(p_motivo), auth.uid(),
            case when directa then 'confirmada' else 'pendiente' end,
            case when directa then auth.uid() end, case when directa then now() end)
    returning id into nuevo;
  exception when exclusion_violation then
    raise exception 'TURNO_OCUPADO';
  end;
  return nuevo;
end;
$$;

-- Aprobar o rechazar (administrador o asistente, nunca la propia reserva).
create or replace function public.resolver_reserva(p_id bigint, p_aprobar boolean, p_motivo text default null)
returns void language plpgsql security definer set search_path = public as $$
declare r public.reservas%rowtype;
begin
  if not public.aprueba_reservas() then raise exception 'SIN_PERMISO'; end if;
  select * into r from public.reservas where id = p_id for update;
  if not found then raise exception 'NO_EXISTE'; end if;
  if r.estado <> 'pendiente' then raise exception 'NO_PENDIENTE'; end if;
  if r.solicitante_id = auth.uid() then raise exception 'PROPIA_RESERVA'; end if;
  if not p_aprobar and coalesce(length(trim(p_motivo)), 0) = 0 then raise exception 'FALTA_MOTIVO'; end if;
  update public.reservas
     set estado = case when p_aprobar then 'confirmada' else 'rechazada' end,
         resuelto_por = auth.uid(), resuelto_en = now(), motivo_resolucion = nullif(trim(p_motivo), '')
   where id = p_id;
end;
$$;

-- Cancelar: la propia persona (antes de que empiece) o el personal.
create or replace function public.cancelar_reserva(p_id bigint, p_motivo text default null)
returns void language plpgsql security definer set search_path = public as $$
declare r public.reservas%rowtype;
begin
  if not public.cuenta_activa() then raise exception 'SIN_PERMISO'; end if;
  select * into r from public.reservas where id = p_id for update;
  if not found then raise exception 'NO_EXISTE'; end if;
  if r.estado not in ('pendiente', 'confirmada') then raise exception 'YA_CERRADA'; end if;
  if not public.aprueba_reservas() then
    if r.solicitante_id <> auth.uid() then raise exception 'SIN_PERMISO'; end if;
    if r.inicio <= now() then raise exception 'YA_EMPEZO'; end if;
  end if;
  update public.reservas
     set estado = 'cancelada', resuelto_por = auth.uid(), resuelto_en = now(), motivo_resolucion = nullif(trim(p_motivo), '')
   where id = p_id;
end;
$$;

revoke execute on function public.crear_reserva(text, bigint, timestamptz, int, text),
  public.resolver_reserva(bigint, boolean, text), public.cancelar_reserva(bigint, text) from public, anon;
grant execute on function public.crear_reserva(text, bigint, timestamptz, int, text),
  public.resolver_reserva(bigint, boolean, text), public.cancelar_reserva(bigint, text) to authenticated;

select 'ok' as resultado;
