CREATE OR REPLACE FUNCTION public.status_assinatura_efetiva(p_loja_id bigint)
 RETURNS TABLE(status text, trial_fim date, proxima_cobranca date, valor_mensal numeric, plano text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_sub record;
  v_melhor record;
begin
  -- só deixa consultar se quem está chamando tem alguma relação real com essa loja
  if not (
    exists(select 1 from loja_membros where user_id = auth.uid() and loja_membros.loja_id = p_loja_id)
    or exists(select 1 from perfis where id = auth.uid() and perfis.loja_id = p_loja_id)
    or sou_admin()
  ) then
    raise exception 'Sem permissão pra ver a assinatura dessa loja';
  end if;

  select * into v_sub from assinaturas where loja_id = p_loja_id;

  -- Cortesia individual: não comprova pagamento para outras lojas da rede.
  if v_sub.status = 'cortesia' then
    return query select 'cortesia'::text, v_sub.trial_fim, null::date, 0::numeric, v_sub.plano;
    return;
  end if;

  -- compatibilidade com o encadeamento manual já existente (isenta + vinculada_loja_id)
  if v_sub.status = 'isenta' and v_sub.vinculada_loja_id is not null then
    select * into v_sub from assinaturas where loja_id = v_sub.vinculada_loja_id;
  end if;

  -- 'ativa' com proxima_cobranca no passado não é confiável — o webhook pode nunca ter
  -- avisado. Trata como vencida de verdade antes de decidir qualquer atalho.
  if v_sub.status = 'ativa' and v_sub.proxima_cobranca is not null and v_sub.proxima_cobranca < current_date then
    v_sub.status := 'vencida';
  end if;

  -- se a própria loja (ou a loja vinculada manualmente) já está ativa/isenta, não
  -- precisa olhar a rede — devolve direto
  if v_sub.status in ('ativa','isenta') then
    return query select v_sub.status, v_sub.trial_fim, v_sub.proxima_cobranca, v_sub.valor_mensal, v_sub.plano;
    return;
  end if;

  -- rede: se QUALQUER outra loja onde o(s) mesmo(s) dono(s) desta loja também é
  -- owner estiver ativa/isenta (e, se ativa, com proxima_cobranca não vencida), essa
  -- loja também fica liberada.
  --
  -- IMPORTANTE: cada candidata precisa ser resolvida com a MESMA lógica acima (seguir
  -- vinculada_loja_id se for isenta-encadeada, e tratar 'ativa' vencida como vencida)
  -- antes de valer como prova de pagamento — senão um grupo inteiro de lojas "isenta"
  -- apontando pro mesmo dono vencido se validava em círculo.
  --
  -- NOTA: os nomes de retorno da function (status, trial_fim, proxima_cobranca,
  -- valor_mensal, plano) viram variáveis PL/pgSQL visíveis na function inteira. Por
  -- isso as colunas calculadas aqui usam nomes com prefixo "cand_" — usar os mesmos
  -- nomes de volta (ex.: "status") dá erro 42702 "column reference is ambiguous",
  -- porque o Postgres não sabe se é a variável de saída ou a coluna da CTE.
  with candidatas as (
    select lm2.loja_id
    from loja_membros lm1
    join loja_membros lm2 on lm2.user_id = lm1.user_id and lm2.role = 'owner'
    where lm1.loja_id = p_loja_id and lm1.role = 'owner'
  ),
  resolvidas as (
    select
      coalesce(av.status, ac.status) as cand_status_base,
      coalesce(av.trial_fim, ac.trial_fim) as cand_trial_fim,
      coalesce(av.proxima_cobranca, ac.proxima_cobranca) as cand_proxima_cobranca,
      coalesce(av.valor_mensal, ac.valor_mensal) as cand_valor_mensal,
      coalesce(av.plano, ac.plano) as cand_plano
    from candidatas c
    join assinaturas ac on ac.loja_id = c.loja_id
    left join assinaturas av
      on av.loja_id = ac.vinculada_loja_id
     and ac.status = 'isenta' and ac.vinculada_loja_id is not null
  ),
  finais as (
    select
      case
        when cand_status_base = 'ativa' and cand_proxima_cobranca is not null and cand_proxima_cobranca < current_date
        then 'vencida' else cand_status_base
      end as cand_status,
      cand_trial_fim, cand_proxima_cobranca, cand_valor_mensal, cand_plano
    from resolvidas
  )
  select cand_status, cand_trial_fim, cand_proxima_cobranca, cand_valor_mensal, cand_plano
  into v_melhor
  from finais
  where cand_status = 'isenta' or (cand_status = 'ativa' and (cand_proxima_cobranca is null or cand_proxima_cobranca >= current_date))
  order by (cand_status = 'ativa') desc, cand_proxima_cobranca desc nulls last
  limit 1;

  if v_melhor.cand_status is not null then
    return query select v_melhor.cand_status, v_melhor.cand_trial_fim, v_melhor.cand_proxima_cobranca, v_melhor.cand_valor_mensal, v_melhor.cand_plano;
    return;
  end if;

  -- ninguém da rede está pago de verdade — devolve o status real da própria loja (trial/vencida)
  return query select v_sub.status, v_sub.trial_fim, v_sub.proxima_cobranca, v_sub.valor_mensal, v_sub.plano;
end;
$function$
;

-- Impede que um cliente sem acesso Master se atribua isenção ou vínculo por INSERT.
drop policy if exists "Inserir propria assinatura" on public.assinaturas;
create policy "Inserir propria assinatura" on public.assinaturas for insert to authenticated
with check (sou_admin() or (loja_id = minha_loja_id() and status = 'trial' and vinculada_loja_id is null and asaas_customer_id is null and asaas_sub_id is null and valor_mensal = 250 and proxima_cobranca is null));


-- Mantém o histórico por cobrança/evento único; NULL histórico não é removido.
create unique index if not exists cobrancas_asaas_evento_unique
on public."cobranças"(asaas_charge_id,status);
