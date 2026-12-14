-- Segurança (auditoria de 14/12/2026)
--
-- 1) perfis: qualquer usuário logado conseguia mudar o próprio is_admin/role
--    (a policy "Usuário edita o próprio perfil" não trava colunas e o papel
--    authenticated tinha UPDATE em todas). Agora:
--    - UPDATE direto só nas colunas que o app edita;
--    - um trigger barra is_admin/role/email/id por quem não é admin, mesmo que
--      alguém devolva o grant no futuro, e força is_admin=false no cadastro.
--    Funções SECURITY DEFINER (trocar_papel_gerente etc.) rodam como dono e não
--    passam pela trava.
--
-- 2) config_sistema: a chave do Asaas e o token do webhook eram lidos pelo
--    navegador do admin. Agora só as Edge Functions (service role) leem esses
--    valores; o painel grava por RPC e vê apenas os 4 últimos caracteres.

begin;

-- ── 1. perfis ────────────────────────────────────────────────────────────
revoke update on public.perfis from anon, authenticated;
grant update (nome, tema, cor_destaque, cpf, ordem, loja_id) on public.perfis to authenticated;
revoke insert, delete on public.perfis from anon;

create or replace function public.guard_perfis_privilegiados()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  -- Só vale para chamadas diretas da API (navegador). Funções definer, service
  -- role e SQL Editor rodam com outro current_user e passam direto.
  if current_user not in ('anon', 'authenticated') then
    return new;
  end if;
  if coalesce(public.sou_admin(), false) then
    return new;
  end if;
  if tg_op = 'INSERT' then
    new.is_admin := false;
    return new;
  end if;
  if new.is_admin is distinct from old.is_admin
     or new.role is distinct from old.role
     or new.email is distinct from old.email
     or new.id is distinct from old.id then
    raise exception 'Sem permissão para alterar este campo do perfil.' using errcode = '42501';
  end if;
  return new;
end;
$$;

drop trigger if exists trg_guard_perfis_privilegiados on public.perfis;
create trigger trg_guard_perfis_privilegiados
  before insert or update on public.perfis
  for each row execute function public.guard_perfis_privilegiados();

revoke execute on function public.guard_perfis_privilegiados() from public, anon, authenticated;

-- ── 2. config_sistema ────────────────────────────────────────────────────
drop policy if exists "Admin gerencia config" on public.config_sistema;
create policy "Admin lê config não secreta" on public.config_sistema
  for select to authenticated
  using (public.sou_admin() and chave not in ('asaas_key', 'asaas_webhook_token'));
revoke insert, update, delete on public.config_sistema from anon, authenticated;

-- Grava chave (opcional: vazio mantém a atual) e modo. Só admin.
create or replace function public.salvar_config_asaas(p_key text, p_modo text)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not coalesce(public.sou_admin(), false) then
    raise exception 'Apenas o admin master pode alterar o Asaas.' using errcode = '42501';
  end if;
  if p_modo not in ('sandbox', 'producao') then
    raise exception 'Modo inválido.';
  end if;
  if nullif(btrim(coalesce(p_key, '')), '') is not null then
    insert into public.config_sistema (chave, valor, updated_at)
    values ('asaas_key', btrim(p_key), now())
    on conflict (chave) do update set valor = excluded.valor, updated_at = excluded.updated_at;
  end if;
  insert into public.config_sistema (chave, valor, updated_at)
  values ('asaas_modo', p_modo, now())
  on conflict (chave) do update set valor = excluded.valor, updated_at = excluded.updated_at;
end;
$$;

-- Para o painel mostrar "chave terminada em 1234" sem baixar a chave.
create or replace function public.asaas_chave_final()
returns text
language sql
stable
security definer
set search_path = public
as $$
  select case when coalesce(public.sou_admin(), false)
              then right(valor, 4) end
  from public.config_sistema where chave = 'asaas_key';
$$;

revoke execute on function public.salvar_config_asaas(text, text), public.asaas_chave_final() from public, anon;
grant execute on function public.salvar_config_asaas(text, text), public.asaas_chave_final() to authenticated;

commit;
