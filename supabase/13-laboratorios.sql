-- =====================================================================
--  LabHub — Varios laboratorios en una sola base
--  Ejecutar después de 12-reservas.sql. Se puede repetir.
--
--  Cada dato (insumos, equipos, rollos, movimientos, préstamos, reservas, tipos de
--  cambio, auditoría) pertenece a un laboratorio (laboratorio_id) y cada persona
--  pertenece a uno (perfiles.laboratorio_id). Una política restrictiva en cada tabla
--  hace que nadie vea ni toque datos de otro laboratorio.
--  Hoy existe solo 'logistica'. Para sumar uno:
--     insert into public.laboratorios (id, nombre, subtitulo, orden) values ('mecatronica', 'Laboratorio de Mecatrónica', 'ITRSO · UTEC', 2);
--  (el horario de reservas del laboratorio nuevo se crea solo, con los valores por defecto).
--
--  Pendiente antes de sumar el segundo laboratorio (las funciones de administración
--  actuales no filtran por laboratorio): ver README → "Varios laboratorios".
-- =====================================================================

create table if not exists public.laboratorios (
  id         text primary key check (id ~ '^[a-z0-9-]+$'),
  nombre     text not null,
  subtitulo  text,
  activo     boolean not null default true,
  orden      int not null default 1
);
insert into public.laboratorios (id, nombre, subtitulo, orden)
values ('logistica', 'Laboratorio de Logística', 'ITRSO · UTEC', 1) on conflict do nothing;
alter table public.laboratorios enable row level security;
drop policy if exists "labs_leer" on public.laboratorios;
create policy "labs_leer" on public.laboratorios for select to anon, authenticated using (activo);   -- el nombre es público: se elige antes de ingresar
revoke all on public.laboratorios from anon, authenticated;
grant select on public.laboratorios to anon, authenticated;

-- Laboratorio de cada persona
alter table public.perfiles add column if not exists laboratorio_id text not null default 'logistica' references public.laboratorios(id);
create or replace function public.mi_lab()
returns text language sql stable security definer set search_path = public as $$
  select laboratorio_id from public.perfiles where id = auth.uid()
$$;
revoke execute on function public.mi_lab() from public, anon;
grant execute on function public.mi_lab() to authenticated;

-- Columna laboratorio_id en los datos (los existentes quedan en 'logistica')
do $$
declare t text;
begin
  foreach t in array array['insumos','equipos','rollos','movimientos_insumos','prestamos','tipos_cambio','auditoria','reservas','config_reservas','usuarios_previstos']
  loop
    execute format('alter table public.%I add column if not exists laboratorio_id text not null default coalesce(public.mi_lab(), ''logistica'') references public.laboratorios(id)', t);
    execute format('create index if not exists %I on public.%I (laboratorio_id)', t || '_lab_idx', t);
    execute format('drop policy if exists "lab_aislado" on public.%I', t);
    execute format('create policy "lab_aislado" on public.%I as restrictive for all to authenticated using (laboratorio_id = public.mi_lab()) with check (laboratorio_id = public.mi_lab())', t);
  end loop;
end $$;

-- Cada persona ve solo a las de su laboratorio (y a sí misma)
drop policy if exists "lab_aislado" on public.perfiles;
create policy "lab_aislado" on public.perfiles as restrictive for all to authenticated
  using (id = auth.uid() or laboratorio_id = public.mi_lab()) with check (id = auth.uid() or laboratorio_id = public.mi_lab());
create index if not exists perfiles_lab_idx on public.perfiles (laboratorio_id);

-- Horario de reservas: uno por laboratorio
alter table public.config_reservas drop constraint if exists config_reservas_pkey;
alter table public.config_reservas drop constraint if exists config_reservas_id_check;
alter table public.config_reservas alter column id drop not null;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'config_reservas_lab_pkey') then
    alter table public.config_reservas add constraint config_reservas_lab_pkey primary key (laboratorio_id);
  end if;
end $$;
create or replace function public.crear_config_lab() returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into public.config_reservas (id, laboratorio_id) values (true, new.id) on conflict do nothing;
  return new;
end; $$;
drop trigger if exists crear_config_lab on public.laboratorios;
create trigger crear_config_lab after insert on public.laboratorios for each row execute function public.crear_config_lab();

-- Reservas: el recurso incluye el laboratorio (el "laboratorio" de un lab no choca con el de otro)
drop view if exists public.v_reservas;
alter table public.reservas drop constraint if exists reservas_sin_solape;
alter table public.reservas drop column if exists recurso;
alter table public.reservas add column recurso text generated always as
  (laboratorio_id || ':' || case when tipo = 'espacio' then 'espacio' else 'equipo:' || equipo_id end) stored;
alter table public.reservas add constraint reservas_sin_solape exclude using gist (recurso with =, tstzrange(inicio, fin) with &&)
  where (estado in ('pendiente', 'confirmada'));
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

create or replace view public.v_turnos_ocupados as
  select r.id, r.tipo, r.equipo_id, r.inicio, r.fin, r.estado,
         (r.solicitante_id = auth.uid()) as es_mia
    from public.reservas r
   where r.estado in ('pendiente', 'confirmada') and public.cuenta_activa() and r.laboratorio_id = public.mi_lab();
revoke all on public.v_turnos_ocupados from anon;
grant select on public.v_turnos_ocupados to authenticated;

create or replace view public.v_equipos_reservables as
  select e.id, e.codigo_serie, e.nombre, e.categoria, e.marca_modelo, e.ubicacion, e.estado
    from public.equipos e
   where e.conjunto_id is null and e.estado <> 'En mantenimiento' and public.cuenta_activa() and e.laboratorio_id = public.mi_lab();
revoke all on public.v_equipos_reservables from anon;
grant select on public.v_equipos_reservables to authenticated;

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

  select * into cfg from public.config_reservas where laboratorio_id = public.mi_lab();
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

-- Alta de cuentas: toman el laboratorio elegido al ingresar (o el que tenga previsto el administrador)
create or replace function public.crear_perfil()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  correo text := lower(new.email);
  rol_inicial text;
  nombre_inicial text := nullif(trim(new.raw_user_meta_data ->> 'nombre'), '');
  previo public.usuarios_previstos%rowtype;
  lab_inicial text := coalesce(nullif(trim(new.raw_user_meta_data ->> 'laboratorio'), ''), 'logistica');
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
    lab_inicial := previo.laboratorio_id;
    nombre_inicial := coalesce(previo.nombre, nombre_inicial);
    delete from public.usuarios_previstos where email = correo;
  end if;

  if not exists (select 1 from public.laboratorios where id = lab_inicial and activo) then lab_inicial := 'logistica'; end if;

  insert into public.perfiles (id, email, nombre, rol, laboratorio_id)
  values (new.id, correo, nombre_inicial, rol_inicial, lab_inicial)
  on conflict (id) do update set email = excluded.email;
  return new;
end;
$$;

select 'ok' as resultado;
