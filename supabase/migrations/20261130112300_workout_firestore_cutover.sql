create table public.workout_documents (
  collection text not null check (collection in ('daily_logs', 'totals')),
  document_id text not null check (document_id <> '' and position('/' in document_id) = 0),
  data jsonb not null check (jsonb_typeof(data) = 'object'),
  primary key (collection, document_id)
);

create table public.workout_state (
  singleton boolean primary key default true check (singleton),
  access_key_hash bytea not null,
  imported_at timestamptz
);

alter table public.workout_documents enable row level security;
alter table public.workout_state enable row level security;
revoke all on public.workout_documents, public.workout_state from public, anon, authenticated;
grant select, insert, update, delete on public.workout_documents to service_role;
grant select, update on public.workout_state to service_role;

create function public.workout_access(p_key text) returns boolean
language sql stable security invoker set search_path = ''
as $$
  select exists (
    select 1 from public.workout_state
    where access_key_hash = pg_catalog.sha256(pg_catalog.convert_to(p_key, 'UTF8'))
  );
$$;

create function public.workout_snapshot() returns jsonb
language sql stable security invoker set search_path = ''
as $$
  select jsonb_build_object(
    'state', (select imported_at from public.workout_state),
    'daily_logs', coalesce(
      jsonb_object_agg(document_id, data) filter (where collection = 'daily_logs'), '{}'::jsonb),
    'totals', coalesce(
      jsonb_object_agg(document_id, data) filter (where collection = 'totals'), '{}'::jsonb)
  ) from public.workout_documents;
$$;

create function public.workout_import(p_snapshot jsonb) returns jsonb
language plpgsql security invoker set search_path = ''
as $$
declare
  v_imported_at timestamptz;
begin
  select imported_at into strict v_imported_at
  from public.workout_state where singleton for update;
  if v_imported_at is not null then
    return public.workout_snapshot();
  end if;

  if exists (select 1 from public.workout_documents) then
    raise exception 'The migration destination already contains data';
  end if;

  insert into public.workout_documents (collection, document_id, data)
  select 'daily_logs', key, value from jsonb_each(p_snapshot->'daily_logs')
  union all
  select 'totals', key, value from jsonb_each(p_snapshot->'totals');

  if (public.workout_snapshot() - 'state') is distinct from p_snapshot then
    raise exception 'The imported documents differ from the Firestore snapshot';
  end if;

  update public.workout_state set imported_at = now() where singleton;
  return public.workout_snapshot();
end;
$$;

create function public.workout_save_day(
  p_day text, p_data jsonb, p_prs jsonb, p_expected_logs jsonb
) returns void
language plpgsql security invoker set search_path = ''
as $$
declare
  v_imported_at timestamptz;
begin
  select imported_at into strict v_imported_at
  from public.workout_state where singleton for update;

  if v_imported_at is null then
    raise exception 'Import the Firestore data before recording workouts';
  end if;
  if public.workout_snapshot()->'daily_logs' is distinct from p_expected_logs then
    raise exception using errcode = '40001', message = 'Workout history changed';
  end if;
  if p_day !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then
    raise exception 'Invalid workout date';
  end if;

  if p_data is null then
    delete from public.workout_documents
    where collection = 'daily_logs' and document_id = p_day;
  else
    insert into public.workout_documents (collection, document_id, data)
    values ('daily_logs', p_day, p_data)
    on conflict (collection, document_id) do update set data = excluded.data;
  end if;

  insert into public.workout_documents (collection, document_id, data)
  values ('totals', 'prs', p_prs)
  on conflict (collection, document_id) do update set data = excluded.data;
end;
$$;

revoke execute on function public.workout_access(text), public.workout_snapshot(),
  public.workout_import(jsonb), public.workout_save_day(text, jsonb, jsonb, jsonb)
from public, anon, authenticated;
grant execute on function public.workout_access(text), public.workout_snapshot(),
  public.workout_import(jsonb), public.workout_save_day(text, jsonb, jsonb, jsonb)
to service_role;
