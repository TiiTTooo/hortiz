-- Isolamento entre lojas (auditoria de 26/12/2026).
-- Fecha quatro caminhos pelos quais uma conta recém-criada alcançava loja de outro cliente:
--  1) loja_membros aceitava INSERT de qualquer loja e papel, bastando user_id = auth.uid();
--  2) perfis aceitava role 'owner' em qualquer loja sem perfil principal (rede com várias lojas);
--  3) o convite podia ter loja_id e role trocados pelo convidado ao ser marcado como usado;
--  4) lojas (CNPJ, telefone, endereço) e convites pendentes (e-mail) eram visíveis a terceiros.
-- Pode rodar mais de uma vez. Não apaga nem altera dados existentes.
begin;

-- ── Convites ────────────────────────────────────────────────────────────────
-- aceito_em: o vínculo só pode ser criado logo após o aceite. Sem isso, quem foi removido
-- da loja voltaria sozinho usando o convite antigo, que continua marcado como usado.
alter table public.convites_usuario add column if not exists aceito_em timestamptz;

create or replace function public.guard_convite_aceite()
returns trigger language plpgsql set search_path = public as $$
begin
  if current_user not in ('anon', 'authenticated') then
    return new;
  end if;
  if tg_op = 'INSERT' then
    new.usado := false;
    new.aceito_em := null;
    return new;
  end if;
  if new.id is distinct from old.id
     or new.email is distinct from old.email
     or new.loja_id is distinct from old.loja_id
     or new.role is distinct from old.role
     or new.criado_por is distinct from old.criado_por then
    raise exception 'O convite não pode ser alterado.' using errcode = '42501';
  end if;
  new.aceito_em := case when new.usado and not old.usado then now() else old.aceito_em end;
  return new;
end;
$$;

drop trigger if exists trg_guard_convite_aceite on public.convites_usuario;
create trigger trg_guard_convite_aceite
  before insert or update on public.convites_usuario
  for each row execute function public.guard_convite_aceite();

drop policy if exists "Ver convites" on public.convites_usuario;
create policy "Ver convites" on public.convites_usuario for select to authenticated
using (
  criado_por = auth.uid()
  or public.sou_admin()
  or lower(trim(email)) = lower(trim(auth.jwt() ->> 'email'))
);

-- O cadastro consulta o convite antes do login: responde só pelo e-mail exato, sem listar.
create or replace function public.buscar_convite(p_email text)
returns table (id bigint, loja_id bigint, role text)
language sql stable security definer set search_path = public as $$
  select c.id, c.loja_id, c.role
    from public.convites_usuario c
   where lower(trim(c.email)) = lower(trim(p_email))
     and c.usado = false
   order by c.created_at desc
   limit 1;
$$;
revoke all on function public.buscar_convite(text) from public;
grant execute on function public.buscar_convite(text) to anon, authenticated;

-- Convite aceito há pouco pela própria pessoa, para esta loja e este papel.
create or replace function public.tenho_convite_aceito(p_loja_id bigint, p_role text)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.convites_usuario c
     where c.loja_id = p_loja_id
       and c.role = p_role
       and c.usado = true
       and c.aceito_em > now() - interval '15 minutes'
       and lower(trim(c.email)) = lower(trim(auth.jwt() ->> 'email'))
  );
$$;
revoke all on function public.tenho_convite_aceito(bigint, text) from public, anon;
grant execute on function public.tenho_convite_aceito(bigint, text) to authenticated;

-- Já existe em produção, mas nunca tinha entrado nas migrations do repositório.
create or replace function public.sou_dono_da_loja(p_loja_id bigint)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from loja_membros
    where user_id = auth.uid() and role = 'owner' and loja_id = p_loja_id
  );
$$;

-- ── Vínculo com a loja ──────────────────────────────────────────────────────
-- O dono continua sendo vinculado pelo gatilho criar_membro_dono_loja ao criar a loja.
drop policy if exists "Usuário se registra como dono da loja que criou" on public.loja_membros;
drop policy if exists "Convidado entra na loja do convite" on public.loja_membros;
create policy "Convidado entra na loja do convite" on public.loja_membros for insert to authenticated
with check (user_id = auth.uid() and public.tenho_convite_aceito(loja_id, role));

-- ── Perfil ──────────────────────────────────────────────────────────────────
drop policy if exists "Usuário cria o próprio perfil no cadastro" on public.perfis;
create policy "Usuário cria o próprio perfil no cadastro" on public.perfis for insert to authenticated
with check (
  id = auth.uid()
  and (
    public.sou_admin()
    or (role = 'owner' and public.sou_dono_da_loja(loja_id))
    or public.tenho_convite_aceito(loja_id, role)
  )
);

-- ── Lojas ───────────────────────────────────────────────────────────────────
-- A regra antiga procurava "loja sem perfil", mas essa busca também passa pelas permissões
-- de quem pergunta: como ninguém enxerga o perfil dos outros, toda loja parecia sem perfil.
-- O INSERT ... RETURNING do app lê a linha antes de o gatilho criar o vínculo do dono;
-- esta função cobre só esse instante e enxerga todos os vínculos.
create or replace function public.loja_recem_criada(p_loja_id bigint, p_created_at timestamptz)
returns boolean language sql stable security definer set search_path = public as $$
  select p_created_at > now() - interval '1 minute'
     and not exists (select 1 from public.loja_membros where loja_id = p_loja_id)
     and not exists (select 1 from public.perfis where loja_id = p_loja_id);
$$;
revoke all on function public.loja_recem_criada(bigint, timestamptz) from public, anon;
grant execute on function public.loja_recem_criada(bigint, timestamptz) to authenticated;

drop policy if exists "select_propria_loja_ou_recem_criada" on public.lojas;
create policy "select_propria_loja_ou_recem_criada" on public.lojas for select to authenticated
using (
  id = public.minha_loja_id()
  or public.sou_admin()
  or public.loja_recem_criada(id, created_at)
);

-- O aviso de CNPJ repetido dependia de enxergar a loja dos outros. Agora só diz sim ou não.
create or replace function public.documento_em_outra_loja(p_documento text, p_excluir bigint default null)
returns boolean language sql stable security definer set search_path = public as $$
  select auth.uid() is not null
     and exists (
       select 1 from public.lojas
        where cnpj = p_documento and (p_excluir is null or id <> p_excluir)
     );
$$;
revoke all on function public.documento_em_outra_loja(text, bigint) from public, anon;
grant execute on function public.documento_em_outra_loja(text, bigint) to authenticated;

commit;
