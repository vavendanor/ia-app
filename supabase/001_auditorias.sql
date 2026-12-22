-- Tabla de auditorías: sirve para el límite real (2 cada 24 h) y para guardar contactos.
create table if not exists public.auditorias (
  id uuid primary key default gen_random_uuid(),
  creado_en timestamptz not null default now(),
  correo text not null,
  ip_hash text not null,
  sitio text,
  puntaje_general int,
  acepta_marketing boolean not null default false,
  version_consentimiento text not null default '2026-12'
);
create index if not exists auditorias_ip_idx on public.auditorias (ip_hash, creado_en desc);
create index if not exists auditorias_correo_idx on public.auditorias (correo, creado_en desc);
-- Solo el servidor (service role) puede leer/escribir: sin políticas = nadie más accede.
alter table public.auditorias enable row level security;
