-- Teste do isolamento entre lojas. Roda num Postgres descartável, nunca no banco real:
--   tests/isolamento_lojas.sh
-- Cada bloco simula uma conta logada e falha com exceção se o acesso indevido passar.
\set ON_ERROR_STOP on
create or replace function pg_temp.entrar(p_id uuid, p_email text) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub',p_id,'email',p_email,'role','authenticated')::text, false);
$$;
create or replace function pg_temp.barrado(p_sql text, p_nome text) returns void language plpgsql as $$
begin
  execute p_sql;
  raise exception 'FALHOU: % foi aceito', p_nome;
exception when insufficient_privilege then raise notice 'ok: % barrado', p_nome;
end $$;
create or replace function pg_temp.confere(p_ok boolean, p_nome text) returns void language plpgsql as $$
begin
  if p_ok is not true then raise exception 'FALHOU: %', p_nome; end if;
  raise notice 'ok: %', p_nome;
end $$;

insert into auth.users(id,email) values
 ('00000000-0000-0000-0000-00000000000a','dona@a.test'),
 ('00000000-0000-0000-0000-00000000000b','intruso@b.test'),
 ('00000000-0000-0000-0000-00000000000c','gerente@c.test');

-- Cadastro normal da dona, igual ao app: cria loja lendo a linha de volta, depois o perfil.
select pg_temp.entrar('00000000-0000-0000-0000-00000000000a','dona@a.test');
set role authenticated;
insert into lojas(nome,cnpj,tel) values ('Loja A1','11111111000111','1199') returning id as a1 \gset
insert into perfis(id,nome,email,role,loja_id,is_admin) values (auth.uid(),'Dona','dona@a.test','owner',:a1,false);
-- Segunda loja: fica sem perfil principal, que era o caso explorável.
insert into lojas(nome,cnpj,tel) values ('Loja A2','22222222000122','1198') returning id as a2 \gset
insert into convites_usuario(email,loja_id,role,criado_por) values ('gerente@c.test',:a1,'manager',auth.uid()) returning id as conv \gset
select pg_temp.confere((select count(*) from lojas)=2,'dona vê as duas lojas dela');
reset role;

-- Conta nova sem relação com a loja A.
select pg_temp.entrar('00000000-0000-0000-0000-00000000000b','intruso@b.test');
set role authenticated;
select pg_temp.confere((select count(*) from lojas)=0,'intruso não vê loja de ninguém');
select pg_temp.confere((select count(*) from convites_usuario)=0,'intruso não vê convites');
select pg_temp.barrado(format('insert into loja_membros(user_id,loja_id,role) values (auth.uid(),%s,''owner'')',:a1),'entrar como dono na loja A1');
select pg_temp.barrado(format('insert into perfis(id,nome,email,role,loja_id) values (auth.uid(),''x'',''intruso@b.test'',''owner'',%s)',:a2),'perfil de dono na loja A2');
insert into lojas(nome,cnpj) values ('Loja B','33333333000133') returning id as b1 \gset
insert into perfis(id,nome,email,role,loja_id) values (auth.uid(),'Intruso','intruso@b.test','owner',:b1);
select pg_temp.confere((select count(*) from lojas)=1,'depois do cadastro vê só a própria loja');
select pg_temp.confere(documento_em_outra_loja('11111111000111'),'aviso de CNPJ repetido continua');
reset role;

-- Visitante sem login: consulta só pelo e-mail exato.
select set_config('request.jwt.claims','{"role":"anon"}',false);
set role anon;
select pg_temp.confere((select count(*) from convites_usuario)=0,'visitante não lista convites');
select pg_temp.confere((select count(*) from buscar_convite('GERENTE@c.test '))=1,'convite encontrado pelo e-mail');
select pg_temp.confere((select count(*) from buscar_convite('%'))=0,'curinga não acha convite');
reset role;

-- Gerente convidado.
select pg_temp.entrar('00000000-0000-0000-0000-00000000000c','gerente@c.test');
set role authenticated;
select pg_temp.barrado(format('insert into loja_membros(user_id,loja_id,role) values (auth.uid(),%s,''manager'')',:a1),'entrar antes de aceitar');
select pg_temp.barrado(format('update convites_usuario set usado=true, role=''owner'' where id=%s',:conv),'trocar o papel do convite');
select pg_temp.barrado(format('update convites_usuario set usado=true, loja_id=%s where id=%s',:b1,:conv),'trocar a loja do convite');
update convites_usuario set usado=true where id=:conv;
select pg_temp.barrado(format('insert into loja_membros(user_id,loja_id,role) values (auth.uid(),%s,''owner'')',:a1),'aceitar como dono');
insert into perfis(id,nome,email,role,loja_id) values (auth.uid(),'Gerente','gerente@c.test','manager',:a1);
insert into loja_membros(user_id,loja_id,role) values (auth.uid(),:a1,'manager');
select pg_temp.confere((select count(*) from lojas)=1,'gerente entra e vê a loja do convite');
reset role;

-- Dona remove o gerente; o convite antigo não serve mais.
select pg_temp.entrar('00000000-0000-0000-0000-00000000000a','dona@a.test');
set role authenticated;
select remover_acesso_gerente('00000000-0000-0000-0000-00000000000c');
reset role;
update convites_usuario set aceito_em = now() - interval '1 day' where id=:conv;
select pg_temp.entrar('00000000-0000-0000-0000-00000000000c','gerente@c.test');
set role authenticated;
select pg_temp.barrado(format('insert into loja_membros(user_id,loja_id,role) values (auth.uid(),%s,''manager'')',:a1),'gerente removido voltar com convite antigo');
reset role;
