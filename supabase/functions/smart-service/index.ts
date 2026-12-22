// ============================================================
// Edge Function: criar-assinatura-asaas (nome real no Supabase: smart-service)
// Duas ações, controladas pelo parâmetro "action":
// - (padrão / "assinar"): cria/reaproveita cliente e assinatura
//   recorrente no Asaas, devolve o link de pagamento.
// - "cancelar": cancela a assinatura recorrente no Asaas.
// Nome da function tem que continuar sendo "smart-service" (URL),
// porque é assim que o app (Hortiz) já chama ela.
//
// NOVO: cada loja tem um campo "cobranca_para" ('loja' | 'dono').
// - 'loja' (padrão): cobra no CNPJ/CPF cadastrado na própria loja (comportamento de sempre).
// - 'dono': cobra no CPF do dono da conta (cadastrado no perfil dele), e reaproveita
//   o MESMO cliente Asaas entre todas as lojas desse dono que também estiverem
//   nesse modo — assim ele recebe tudo sob o próprio CPF, não uma cobrança por loja.
// ============================================================

import { createClient } from 'jsr:@supabase/supabase-js@2';

// Travado no domínio do app em vez de '*': a autenticação aqui é por Bearer
// token (não cookie), então CORS aberto não era explorável por CSRF passivo —
// mas restringir é defesa em profundidade sem custo real.
const corsHeaders = {
  'Access-Control-Allow-Origin': 'https://hortiz.vercel.app',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

const estadosSemCobranca = ['isenta', 'cortesia'];
const referenciaLoja = (id: number) => `hortiz-loja-${id}`;
const descLegada = (nome: string, descricao: string) =>
  ['Mensal', 'Anual'].some(p => descricao === `Hortiz — ${nome} — Plano ${p}`);

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  let liberar: (() => Promise<unknown>) | undefined;
  try {
    const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
    const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const supabase = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);

    // 1) Identifica quem está chamando (via token de login do app)
    const authHeader = req.headers.get('Authorization') || '';
    const jwt = authHeader.replace('Bearer ', '');
    const { data: userData, error: userErr } = await supabase.auth.getUser(jwt);
    if (userErr || !userData?.user) {
      return jsonResponse({ error: 'Não autenticado. Faça login novamente.' }, 401);
    }
    const userId = userData.user.id;

    // 2) Lê os parâmetros enviados pelo app
    const { loja_id: rawLojaId, plano, action = 'assinar', payment_id, vinculada_loja_id } = await req.json();
    const loja_id = Number(rawLojaId);
    if (!Number.isSafeInteger(loja_id) || loja_id <= 0) {
      return jsonResponse({ error: 'Parâmetro loja_id é obrigatório' }, 400);
    }
    if (!['assinar','cancelar','isentar','diagnosticar','verificar'].includes(action)) {
      return jsonResponse({ error: 'Ação inválida' }, 400);
    }
    if (action === 'assinar' && !['mensal','anual'].includes(plano)) {
      return jsonResponse({ error: 'Parâmetro plano é obrigatório' }, 400);
    }

    // 3) Quem pode gerenciar a assinatura dessa loja:
    //    - Cancelar: só o dono (ou admin master). Ação destrutiva, mexe com receita.
    //    - Assinar / gerar cobrança: dono OU gerente (admin master também). Gerente paga,
    //      mas não cancela — essa distinção é decidida aqui, não só escondendo botão no app.
    const { data: perfil } = await supabase.from('perfis').select('is_admin').eq('id', userId).single();
    if (['isentar','diagnosticar'].includes(action) && !perfil?.is_admin) {
      return jsonResponse({ error: 'Apenas o Master pode gerenciar isenções e diagnosticar cobranças.' }, 403);
    }
    let autorizado = !!perfil?.is_admin;
    if (!autorizado) {
      const rolesPermitidos = action === 'cancelar' ? ['owner'] : ['owner', 'manager'];
      const { data: membro } = await supabase
        .from('loja_membros')
        .select('role')
        .eq('user_id', userId)
        .eq('loja_id', loja_id)
        .in('role', rolesPermitidos)
        .maybeSingle();
      autorizado = !!membro;
    }
    if (!autorizado) {
      const msg = action === 'cancelar'
        ? 'Apenas o dono da loja pode cancelar a assinatura.'
        : 'Você não tem permissão para gerenciar a assinatura dessa loja';
      return jsonResponse({ error: msg }, 403);
    }

    // 4) Lê a chave e o modo (sandbox/produção) configurados no painel Master
    const { data: configRows } = await supabase
      .from('config_sistema')
      .select('chave, valor')
      .in('chave', ['asaas_key', 'asaas_modo']);
    const asaasKey = configRows?.find((c: any) => c.chave === 'asaas_key')?.valor;
    const asaasModo = configRows?.find((c: any) => c.chave === 'asaas_modo')?.valor || 'sandbox';
    if (!asaasKey) {
      return jsonResponse({ error: 'Chave do Asaas não configurada no painel Master' }, 400);
    }
    const baseUrl = (asaasModo === 'production' || asaasModo === 'producao') ? 'https://api.asaas.com/v3' : 'https://api-sandbox.asaas.com/v3';
    const asaasHeaders = { 'Content-Type': 'application/json', 'access_token': asaasKey };

    // Uma única operação de cobrança por loja de cada vez. O UPDATE condicional
    // é atômico (em vez de SELECT seguido de UPDATE, que aceitava cliques concorrentes).
    const { data: loja, error: lojaErro } = await supabase.from('lojas').select('*').eq('id', loja_id).single();
    if (lojaErro || !loja) return jsonResponse({ error: 'Loja não encontrada' }, 404);
    const { data: antes, error: antesErro } = await supabase.from('assinaturas').select('*').eq('loja_id', loja_id).single();
    if (antesErro || !antes) return jsonResponse({ error: 'Salve primeiro a configuração da assinatura.' }, 409);
    const request = async (path: string, init: RequestInit = {}) => {
      const r = await fetch(baseUrl + path, { ...init, headers: asaasHeaders, signal: AbortSignal.timeout(15000) });
      const d = await r.json().catch(() => null);
      return { r, d };
    };
    const listar = async (path: string) => {
      const items: any[] = [];
      for (let offset = 0; offset < 2000; offset += 100) {
        const {r,d} = await request(path + (path.includes('?') ? '&' : '?') + 'limit=100&offset=' + offset);
        if (!r.ok || !Array.isArray(d?.data)) throw new Error('Não foi possível consultar o Asaas com segurança. Nenhuma nova assinatura foi criada.');
        items.push(...d.data);
        if (!d.hasMore) return items;
      }
      throw new Error('A consulta ao Asaas excedeu o limite de segurança; revise manualmente.');
    };
    const localizar = async (sub: any) => {
      const encontradas = new Map<string, any>();
      if (sub.asaas_sub_id) {
        const {r,d} = await request('/subscriptions/' + encodeURIComponent(sub.asaas_sub_id));
        if (r.ok && d && !d.deleted) {
          if (sub.asaas_customer_id && d.customer !== sub.asaas_customer_id) throw new Error('O cliente da assinatura não corresponde à loja; revise no Asaas.');
          encontradas.set(d.id,d);
        } else if (r.status !== 404 && !(r.ok && d?.deleted)) {
          throw new Error('Não foi possível validar a assinatura existente no Asaas; tente novamente.');
        }
      }
      const porReferencia = await listar('/subscriptions?externalReference='+encodeURIComponent(referenciaLoja(loja_id)));
      for (const item of porReferencia) {
        if (!item.deleted && item.externalReference === referenciaLoja(loja_id)) encontradas.set(item.id,item);
      }
      if (sub.asaas_customer_id) {
        const lista = await listar('/subscriptions?customer=' + encodeURIComponent(sub.asaas_customer_id));
        for (const item of lista) {
          if (!item.deleted && item.customer === sub.asaas_customer_id &&
              (item.externalReference === referenciaLoja(loja_id) || (!item.externalReference && descLegada(loja.nome,item.description)))) {
            encontradas.set(item.id,item);
          }
        }
      }
      const assinaturas = [...encontradas.values()];
      if (assinaturas.length) {
        const {data: outras,error} = await supabase.from('assinaturas').select('loja_id,asaas_sub_id')
          .in('asaas_sub_id',assinaturas.map(a => a.id)).neq('loja_id',loja_id);
        if (error || outras?.length) throw new Error('Há assinatura Asaas compartilhada com outra loja; nenhuma alteração automática foi feita.');
      }
      return assinaturas;
    };
    if (action === 'diagnosticar') {
      const encontradas = await localizar(antes);
      const resultado = [];
      for (const a of encontradas) {
        const pagamentos = await listar('/payments?subscription=' + encodeURIComponent(a.id));
        resultado.push({ id:a.id,status:a.status,valor:a.value,proxima:a.nextDueDate,
          pagamentos:pagamentos.map(p=>({id:p.id,status:p.status,valor:p.value,vencimento:p.dueDate})) });
      }
      return jsonResponse({ assinaturas:resultado, duplicadas:encontradas.length > 1, loja_id });
    }
    if (action === 'verificar') {
      if (estadosSemCobranca.includes(antes.status)) return jsonResponse({pago:false,status:antes.status});
      if (!payment_id || !antes.asaas_sub_id) return jsonResponse({error:'Identificação da cobrança indisponível; reabra o pagamento.'},400);
      const {r,d} = await request('/payments/' + encodeURIComponent(payment_id));
      if (!r.ok || d?.subscription !== antes.asaas_sub_id) return jsonResponse({error:'Cobrança não corresponde à loja.'},404);
      return jsonResponse({pago:['RECEIVED','CONFIRMED','RECEIVED_IN_CASH'].includes(d.status) && antes.status==='ativa',status:antes.status});
    }
    if (action === 'assinar' && (loja.ativa === false || estadosSemCobranca.includes(antes.status))) {
      return jsonResponse({ error: 'Esta loja está isenta, vinculada ou desativada. Não será gerada cobrança.' }, 409);
    }
    if (action === 'cancelar' && estadosSemCobranca.includes(antes.status)) {
      return jsonResponse({error:'Uma loja isenta ou vinculada só pode ter a condição alterada pelo Master.'},403);
    }
    const lock = new Date().toISOString();
    const prazo = new Date(Date.now()-180000).toISOString();
    const {data: sub,error: lockErro} = await supabase.from('assinaturas')
      .update({ultima_tentativa_cobranca:lock}).eq('id',antes.id)
      .or('ultima_tentativa_cobranca.is.null,ultima_tentativa_cobranca.lt.'+prazo).select('*').maybeSingle();
    if (lockErro || !sub) return jsonResponse({error:'Já existe uma operação de cobrança em andamento. Aguarde e tente novamente.'},409);
    liberar = async () => supabase.from('assinaturas').update({ultima_tentativa_cobranca:null}).eq('id',sub.id).eq('ultima_tentativa_cobranca',lock);
    if (action === 'assinar' && estadosSemCobranca.includes(sub.status)) return jsonResponse({error:'Loja sem cobrança.'},409);

    if (action === 'isentar' || action === 'cancelar') {
      const vinculo = vinculada_loja_id == null ? null : Number(vinculada_loja_id);
      if (action === 'isentar' && vinculo !== null) {
        if (!Number.isSafeInteger(vinculo) || vinculo === loja_id) return jsonResponse({error:'Vínculo inválido.'},400);
        const {data: pagadora} = await supabase.from('assinaturas').select('id,status').eq('loja_id',vinculo).maybeSingle();
        if (!pagadora || estadosSemCobranca.includes(pagadora.status)) return jsonResponse({error:'Selecione uma loja pagadora, não outra loja isenta.'},400);
      }
      const encontradas = await localizar(sub);
      // Não mexe em cobranças avulsas, recebidas ou clientes inteiros. A exclusão
      // de cada recorrência identificada remove apenas pendentes/vencidas dela.
      for (const a of encontradas) {
        const {r} = await request('/subscriptions/'+encodeURIComponent(a.id),{method:'DELETE'});
        if (!r.ok && r.status !== 404) return jsonResponse({error:'Asaas não confirmou o encerramento de todas as recorrências. Repita a operação para conciliar.'},502);
      }
      const status = action === 'cancelar' ? 'cancelada' : vinculo ? 'isenta' : 'cortesia';
      const {data: salva,error} = await supabase.from('assinaturas').update({
        status, vinculada_loja_id:action==='isentar'?vinculo:null,
        ...(action==='isentar'?{proxima_cobranca:null}:{}),
        asaas_sub_id:null,updated_at:new Date().toISOString()
      }).eq('id',sub.id).select('*').single();
      if (error || !salva) return jsonResponse({error:'Recorrência encerrada no Asaas, mas configuração local não confirmada. Repita para concluir.'},500);
      return jsonResponse({cancelado:true,assinatura:salva,recorrencias_encerradas:encontradas.length});
    }

    // 5.1) Descobre quem é o dono da loja (usado tanto pro modo "dono" quanto como
    //      nome/email padrão do cliente no modo "loja")
    const { data: donoMembro } = await supabase
      .from('loja_membros')
      .select('user_id')
      .eq('loja_id', loja_id)
      .eq('role', 'owner')
      .limit(1)
      .maybeSingle();
    const donoUserId = donoMembro?.user_id || null;
    const donoPerfil = donoUserId
      ? (await supabase.from('perfis').select('nome, email, cpf').eq('id', donoUserId).single()).data
      : null;

    // 5.2) Decide se a cobrança vai pro CNPJ/CPF da própria loja, ou pro CPF do dono
    const cobrarDoDono = loja.cobranca_para === 'dono';
    let documentoCliente: string;
    let nomeCliente: string;
    let emailCliente: string | undefined;

    if (cobrarDoDono) {
      if (!donoPerfil?.cpf) {
        return jsonResponse(
          {
            error:
              'Essa loja está configurada pra cobrar do dono da conta, mas o CPF dele ainda não foi cadastrado em Configurações.',
          },
          400,
        );
      }
      documentoCliente = String(donoPerfil.cpf).replace(/\D/g, '');
      nomeCliente = donoPerfil.nome || 'Dono da conta';
      emailCliente = donoPerfil.email;
    } else {
      documentoCliente = loja.cnpj ? String(loja.cnpj).replace(/\D/g, '') : '';
      if (!documentoCliente) {
        return jsonResponse(
          { error: 'Preencha o CNPJ ou CPF da loja em "Minha Loja" antes de assinar — o Asaas exige esse dado pra gerar a cobrança.' },
          400,
        );
      }
      nomeCliente = loja.nome || donoPerfil?.nome || 'Cliente Hortiz';
      emailCliente = donoPerfil?.email;
    }

    const valorMensal = Number(sub.valor_mensal);
    if (!Number.isFinite(valorMensal) || valorMensal <= 0) return jsonResponse({error:'Valor inválido para cobrança. Ajuste no Master.'},400);
    const valor = plano === 'anual' ? valorMensal * 12 : valorMensal;
    const cycle = plano === 'anual' ? 'YEARLY' : 'MONTHLY';

    // 6) Garante que existe um cliente no Asaas vinculado a essa loja (ou ao dono, no modo "dono")
    let customerId = sub?.asaas_customer_id;

    // 6.1) Modo "dono": antes de criar um cliente novo, procura se alguma OUTRA loja desse
    //      mesmo dono (também no modo "dono") já tem um cliente Asaas — se tiver, reaproveita
    //      o mesmo, pra não gerar um cliente duplicado por escola.
    if (!customerId && cobrarDoDono && donoUserId) {
      const { data: lojasDoMesmoDono } = await supabase
        .from('loja_membros')
        .select('loja_id')
        .eq('user_id', donoUserId)
        .eq('role', 'owner');
      const idsOutrasLojas = (lojasDoMesmoDono || [])
        .map((l: any) => l.loja_id)
        .filter((id: number) => id !== loja_id);

      if (idsOutrasLojas.length) {
        const { data: assinaturasIrmas } = await supabase
          .from('assinaturas')
          .select('asaas_customer_id, lojas!inner(cobranca_para)')
          .in('loja_id', idsOutrasLojas)
          .eq('lojas.cobranca_para', 'dono')
          .not('asaas_customer_id', 'is', null)
          .limit(1);
        if (assinaturasIrmas && assinaturasIrmas.length) {
          customerId = (assinaturasIrmas[0] as any).asaas_customer_id;
          const {error:erroCliente}=await supabase.from('assinaturas').update({ asaas_customer_id: customerId }).eq('loja_id', loja_id);
          if(erroCliente)return jsonResponse({error:'Não foi possível salvar o cliente Asaas.'},500);
        }
      }
    }

    // 6.2) Confere se o cliente salvo ainda existe de verdade no Asaas — pode ter sido
    //      removido manualmente lá (ou ser um resquício de um ambiente antigo). O Asaas
    //      não devolve erro nesse caso, devolve resposta normal com "deleted": true —
    //      por isso confere os dois: status da resposta E esse campo.
    if (customerId) {
      const checkCustResp = await fetch(`${baseUrl}/customers/${customerId}`, { headers: asaasHeaders });
      const checkCustData = await checkCustResp.json().catch(() => null);
      if (checkCustResp.status === 404 || (checkCustResp.ok && checkCustData?.deleted)) {
        customerId = null;
      } else if (!checkCustResp.ok || !checkCustData) {
        return jsonResponse({error:'Não foi possível confirmar o cliente no Asaas. Tente novamente.'},502);
      }
    }

    if (!customerId) {
      const custBody: Record<string, unknown> = {
        name: nomeCliente,
        email: emailCliente,
        cpfCnpj: documentoCliente,
      };
      if (loja.tel) custBody.mobilePhone = String(loja.tel).replace(/\D/g, '');

      const custResp = await fetch(`${baseUrl}/customers`, {
        method: 'POST',
        headers: asaasHeaders,
        body: JSON.stringify(custBody),
      });
      const custData = await custResp.json();
      if (!custResp.ok) {
        const msg = custData?.errors?.[0]?.description || custResp.statusText;
        return jsonResponse({ error: 'Erro ao criar cliente no Asaas: ' + msg }, 400);
      }
      customerId = custData.id;
      const {error:erroCliente}=await supabase.from('assinaturas').update({ asaas_customer_id: customerId }).eq('loja_id', loja_id);
      if(erroCliente)return jsonResponse({error:'Não foi possível salvar o cliente Asaas.'},500);
    } else {
      // Cliente já existe no Asaas — garante que o CPF/CNPJ está sincronizado
      // (cobre o caso de ele ter sido criado antes desse campo estar preenchido,
      // ou de a loja ter trocado de modo loja/dono depois de já ter cliente)
      try {
        await fetch(`${baseUrl}/customers/${customerId}`, {
          method: 'PUT',
          headers: asaasHeaders,
          body: JSON.stringify({ cpfCnpj: documentoCliente }),
        });
      } catch (_e) {
        // se falhar, segue o fluxo normal — o erro real aparecerá na criação da assinatura, se for o caso
      }
    }

    // Reaproveita a recorrência existente, mesmo quando não há boleto pendente.
    // Recupera também recorrências órfãs identificáveis antes de qualquer POST.
    const encontradas = await localizar({...sub,asaas_customer_id:customerId});
    if (encontradas.length > 1) return jsonResponse({error:'Há múltiplas recorrências desta loja no Asaas. O Master deve revisar antes de gerar outra.'},409);
    let atual = encontradas[0];
    if(atual && atual.customer!==customerId) return jsonResponse({error:'Recorrência registrada para outro cliente Asaas; o Master deve conciliar.'},409);
    if (atual && atual.status !== 'ACTIVE') return jsonResponse({error:'A recorrência existente não está ativa. Peça ao Master para conciliá-la antes de gerar outra.'},409);
    if (!atual) {
      const amanha = new Date();
      amanha.setDate(amanha.getDate()+1);
      const {r,d} = await request('/subscriptions',{method:'POST',body:JSON.stringify({
        customer:customerId,billingType:'UNDEFINED',value:valor,nextDueDate:amanha.toISOString().split('T')[0],
        cycle,description:`Hortiz — ${loja.nome} — Plano ${plano==='anual'?'Anual':'Mensal'}`,
        externalReference:referenciaLoja(loja_id)
      })});
      if (!r.ok || !d?.id) return jsonResponse({error:'Erro ao criar assinatura no Asaas: '+(d?.errors?.[0]?.description || r.statusText)},400);
      atual=d;
    } else if (Number(atual.value)!==valor || atual.cycle!==cycle || atual.externalReference!==referenciaLoja(loja_id)) {
      const {r,d} = await request('/subscriptions/'+encodeURIComponent(atual.id),{method:'PUT',body:JSON.stringify({
        value:valor,cycle,updatePendingPayments:true,externalReference:referenciaLoja(loja_id)
      })});
      if (!r.ok || !d || d.deleted) return jsonResponse({error:'Não foi possível atualizar a recorrência existente; nenhuma nova foi criada.'},502);
    }
    const {error: salvarId} = await supabase.from('assinaturas').update({asaas_sub_id:atual.id,plano,valor_mensal:valorMensal}).eq('id',sub.id);
    if (salvarId) return jsonResponse({error:'Não foi possível salvar a referência da recorrência. Tente conciliar antes de gerar novamente.'},500);
    const pagamentos = await listar('/payments?subscription='+encodeURIComponent(atual.id));
    const pagamento = pagamentos.filter(p=>!p.deleted && ['PENDING','OVERDUE'].includes(p.status))
      .sort((a,b)=>String(a.dueDate).localeCompare(String(b.dueDate)))[0];
    if (!pagamento) return jsonResponse({error:'A recorrência já existe; não há cobrança em aberto disponível. Aguarde o Asaas gerar a próxima. Nenhuma assinatura duplicada foi criada.'},409);

    // 9) Busca os dados pra mostrar Pix e boleto embutidos no próprio Hortiz (cartão continua
    //    indo pro link da fatura do Asaas — ver explicação sobre PCI-DSS).
    let pix: { qrCodeImage: string | null; copiaECola: string | null; expiracao: string | null } | null = null;
    let pixDebug: string | null = null;
    try {
      const pixResp = await fetch(`${baseUrl}/payments/${pagamento.id}/pixQrCode`, { headers: asaasHeaders });
      const pixData = await pixResp.json().catch(() => null);
      if (pixResp.ok && pixData?.payload) {
        pix = {
          qrCodeImage: pixData.encodedImage ? `data:image/png;base64,${pixData.encodedImage}` : null,
          copiaECola: pixData.payload,
          expiracao: pixData.expirationDate || null,
        };
      } else {
        pixDebug = `status ${pixResp.status}: ${pixData?.errors?.[0]?.description || JSON.stringify(pixData)}`;
      }
    } catch (e: any) {
      pixDebug = 'exceção: ' + (e?.message || String(e));
    }

    let boleto: { url: string | null; linhaDigitavel: string | null } | null = null;
    let boletoDebug: string | null = null;
    if (pagamento.bankSlipUrl) {
      let linhaDigitavel: string | null = null;
      try {
        const lineResp = await fetch(`${baseUrl}/payments/${pagamento.id}/identificationField`, {
          headers: asaasHeaders,
        });
        const lineData = await lineResp.json().catch(() => null);
        if (lineResp.ok) {
          linhaDigitavel = lineData?.identificationField || null;
        } else {
          boletoDebug = `linha digitável — status ${lineResp.status}: ${lineData?.errors?.[0]?.description || JSON.stringify(lineData)}`;
        }
      } catch (e: any) {
        boletoDebug = 'linha digitável — exceção: ' + (e?.message || String(e));
      }
      boleto = { url: pagamento.bankSlipUrl, linhaDigitavel };
    } else {
      boletoDebug = 'a cobrança não trouxe bankSlipUrl (campo do boleto) na resposta do Asaas';
    }

    return jsonResponse({
      link: pagamento.invoiceUrl,
      payment_id: pagamento.id,
      valor: pagamento.value ?? valor,
      pix,
      boleto,
      // Campo de diagnóstico só aparece pro admin master — não é dado sensível,
      // mas é detalhe técnico que não faz sentido mostrar pro dono comum da loja.
      ...(perfil?.is_admin ? { _debug: { pixDebug, boletoDebug } } : {}),
    });
  } catch (e) {
    return jsonResponse({ error: e?.message || 'Erro inesperado' }, 500);
  } finally {
    if (liberar) await liberar().catch(() => {});
  }
});
