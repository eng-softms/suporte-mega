/* ═══════════════════════════════════════════
   SUPORTE MEGA – Gestão & Diário (área EXCLUSIVA)

   Para que serve:
   - Aba "Gestão & Diário" do menu (seção Gestão, abaixo de Relatórios):
     indicadores, Diário de Feitos (atividades que não entram na fila de
     chamados) e Plano de Ação (tarefas diárias e mensais).
   - Bloco "Relatório Executivo" dentro da tela de Relatórios: consolida
     chamados, feitos, plano de ação e gargalos com terceiros por período
     (diário, semanal, mensal), com impressão/PDF, CSV e Excel.

   Quem pode usar:
   - SÓ as contas da tabela gestao_acesso no Supabase (script
     supabase-gestao-diario.sql). Não depende de admin/superadmin.
   - A tela pergunta ao banco (função is_gestao_owner) logo após o login.
     Sem resposta "sim", o menu e o bloco ficam escondidos, a navegação
     recusa a página e nada é buscado. Mesmo que alguém force a tela pelo
     navegador, as regras RLS do banco não entregam nem aceitam dados.

   Com quem conversa:
   - auth.js: chama verificarAcessoGestao() no login e encerrarGestao()
     ao sair.
   - ui.js: navigate('gestao') chama abrirGestao(); navigate('relatorios')
     chama abrirRelExecutivo(). Também fornece esc, setText, toast,
     openModal, closeModal, prioBadge, lerIntervaloDatas, dentroDoIntervalo,
     downloadCSV, downloadXLSX e fileDateStamp.
   - chamados.js: allChamados e renderBars. relatorios.js: isConcluido.
   - config.js: listas GESTAO_* e PRIO_ORDER.
   ═══════════════════════════════════════════ */

// true quando o banco confirmou que a conta logada tem acesso exclusivo.
let gestaoLiberada = false;
// Cópias na memória dos registros (só preenchidas para quem tem acesso).
let allFeitos = [];
let allPlano  = [];
// Já buscou os dados pelo menos uma vez nesta sessão?
let gestaoCarregada = false;

// Cor da etiqueta de cada status (classes do styles.css).
const GESTAO_BADGE = {
  'Concluído':           'badge-fechado',
  'Em Andamento':        'badge-andamento',
  'Aguardando Terceiro': 'badge-alta',
  'A Fazer':             'badge-aberto',
  'Bloqueado/Terceiro':  'badge-urgente',
};

// ─────────────────────────────────────────
// Pequenos ajudantes
// ─────────────────────────────────────────
// Valor de um campo pelo id ('' se não existir).
const gdVal = id => document.getElementById(id)?.value || '';
// Date → 'AAAA-MM-DD' no horário local (formato dos campos de data).
const gdISO = d => d.toLocaleDateString('en-CA');
const gdHojeISO = () => gdISO(new Date());
// 'AAAA-MM-DD' → milissegundos (meia-noite local) ou null.
const gdDataTs = iso => iso ? new Date(`${iso}T00:00:00`).getTime() : null;
// 'AAAA-MM-DD' → '15/12/2026'.
const gdFmtData = iso => iso ? new Date(`${iso}T00:00:00`).toLocaleDateString('pt-BR') : '–';
// 'AAAA-MM-DD' → 'dezembro de 2026'.
const gdFmtMes = iso => iso ? new Date(`${iso}T00:00:00`).toLocaleDateString('pt-BR', { month: 'long', year: 'numeric' }) : '–';
// Referência de uma tarefa do plano: dia (Diário) ou mês (Mensal).
const gdFmtRef = p => p.escopo === 'Mensal' ? gdFmtMes(p.data_ref) : gdFmtData(p.data_ref);

// Minutos → '2h 15min', '45min' ou '0min'.
function gdFmtTempo(min) {
  const total = Math.max(0, Math.round(Number(min) || 0));
  const h = Math.floor(total / 60), m = total % 60;
  if (!h) return `${m}min`;
  return m ? `${h}h ${m}min` : `${h}h`;
}

// Conta itens por um rótulo e devolve [[rótulo, quantidade], ...] do maior
// para o menor (formato usado por renderBars).
function gdContarPor(lista, rotulo) {
  const mapa = new Map();
  lista.forEach(x => { const k = rotulo(x); mapa.set(k, (mapa.get(k) || 0) + 1); });
  return [...mapa.entries()].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0]), 'pt-BR'));
}

// Preenche um <select> com opções. "vazio" = texto da opção "todos" (opcional).
function gdOpcoes(id, lista, vazio) {
  const el = document.getElementById(id);
  if (!el) return;
  const atual = el.value;
  el.replaceChildren(...(vazio !== undefined ? [new Option(vazio, '')] : []), ...lista.map(v => new Option(v, v)));
  if ([...el.options].some(o => o.value === atual)) el.value = atual;
}

// A tarefa do plano cai no intervalo? Diário: pelo dia. Mensal: se o mês
// da tarefa encosta em qualquer parte do intervalo.
function planoNoIntervalo(p, intervalo) {
  if (p.escopo !== 'Mensal') return dentroDoIntervalo(gdDataTs(p.data_ref), intervalo);
  const d   = new Date(`${p.data_ref}T00:00:00`);
  const ini = new Date(d.getFullYear(), d.getMonth(), 1).getTime();
  const fim = new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime() - 1;
  if (intervalo.de  !== null && fim < intervalo.de)  return false;
  if (intervalo.ate !== null && ini > intervalo.ate) return false;
  return true;
}

// Ordem das listas na memória: mais recentes primeiro.
function gdOrdenarFeitos() {
  allFeitos.sort((a, b) => (b.data || '').localeCompare(a.data || '') || (b.criado_em || '').localeCompare(a.criado_em || ''));
}

// ─────────────────────────────────────────
// Controle de acesso
// ─────────────────────────────────────────
// verificarAcessoGestao(): pergunta ao banco se a conta logada tem acesso.
// Chamada por: handleAuthChange() em auth.js, antes de abrir o sistema.
// Qualquer erro (ex.: script SQL ainda não executado) = sem acesso.
async function verificarAcessoGestao() {
  let ok = false;
  try {
    const { data, error } = await supa.rpc('is_gestao_owner');
    ok = !error && data === true;
  } catch (e) {
    ok = false;
  }
  gestaoLiberada = ok;
  document.documentElement.classList.toggle('is-gestao-owner', ok);
  if (!ok) limparTelaGestao();
  return ok;
}

// encerrarGestao(): tranca a área e apaga os dados da memória e da tela.
// Chamada por: hideApp() em auth.js (saída / troca de usuário).
function encerrarGestao() {
  gestaoLiberada = false;
  document.documentElement.classList.remove('is-gestao-owner');
  limparTelaGestao();
}

// Apaga os registros da memória e o que já foi desenhado na tela.
function limparTelaGestao() {
  allFeitos = [];
  allPlano  = [];
  gestaoCarregada = false;
  ['gf-table-body', 'gp-table-body', 're-gargalos', 're-plano', 're-feitos', 're-cham-bars', 're-feitos-bars']
    .forEach(id => { const el = document.getElementById(id); if (el) el.innerHTML = ''; });
}

// ─────────────────────────────────────────
// Carregamento
// ─────────────────────────────────────────
// Busca todas as linhas de uma tabela em blocos de 1000 (limite por
// consulta do Supabase), para nada ficar de fora com o passar dos meses.
async function gdBuscarTudo(tabela, ordem) {
  const passo = 1000;
  const todos = [];
  for (let inicio = 0; ; inicio += passo) {
    let q = supa.from(tabela).select('*');
    ordem.forEach(([col, asc]) => { q = q.order(col, { ascending: asc }); });
    const { data, error } = await q.order('id', { ascending: true }).range(inicio, inicio + passo - 1);
    if (error) throw error;
    todos.push(...(data || []));
    if (!data || data.length < passo) return todos;
  }
}

// loadGestao(): busca feitos e plano. Devolve true se deu certo.
// Chamada por: abrirGestao(), abrirRelExecutivo() e botão "Atualizar".
async function loadGestao({ silencioso = false } = {}) {
  if (!gestaoLiberada) return false;
  try {
    const [feitos, plano] = await Promise.all([
      gdBuscarTudo('gestao_feitos', [['data', false], ['criado_em', false]]),
      gdBuscarTudo('gestao_plano',  [['data_ref', false], ['criado_em', false]]),
    ]);
    // Saiu da conta enquanto buscava: descarta a resposta.
    if (!gestaoLiberada) return false;
    allFeitos = feitos;
    allPlano  = plano;
    gestaoCarregada = true;
    return true;
  } catch (e) {
    console.error('loadGestao:', e);
    if (!silencioso) {
      toast('Erro ao carregar Gestão & Diário: ' + (e.message || e) + '. Verifique se o script supabase-gestao-diario.sql foi executado.', 'err');
    }
    return false;
  }
}

// Recarrega do banco e redesenha a aba (botão "Atualizar").
async function recarregarGestao() {
  if (await loadGestao()) { renderGestao(); toast('Dados atualizados.', 'ok'); }
}

// ─────────────────────────────────────────
// Aba "Gestão & Diário"
// ─────────────────────────────────────────
// Prepara listas de opções e datas padrão (só na primeira abertura).
function prepararGestao() {
  const page = document.getElementById('page-gestao');
  if (!page || page.dataset.pronto) return;
  gdOpcoes('gf-categoria',   GESTAO_CATEGORIAS);
  gdOpcoes('gf-status',      GESTAO_STATUS_FEITO);
  gdOpcoes('gf-f-categoria', GESTAO_CATEGORIAS, 'Toda categoria');
  gdOpcoes('gf-f-status',    GESTAO_STATUS_FEITO, 'Todos os status');
  gdOpcoes('gp-escopo',      GESTAO_ESCOPOS);
  gdOpcoes('gp-prioridade',  Object.keys(PRIO_ORDER));
  gdOpcoes('gp-f-escopo',    GESTAO_ESCOPOS, 'Diário e mensal');
  gdOpcoes('gp-f-status',    GESTAO_STATUS_PLANO, 'Todos os status');
  gdOpcoes('gpm-escopo',     GESTAO_ESCOPOS);
  gdOpcoes('gpm-prioridade', Object.keys(PRIO_ORDER));
  gdOpcoes('gpm-status',     GESTAO_STATUS_PLANO);
  document.getElementById('gp-prioridade').value = 'Média';
  // Período padrão: do dia 1 do mês até hoje.
  const hoje = new Date();
  document.getElementById('gd-de').value  = gdISO(new Date(hoje.getFullYear(), hoje.getMonth(), 1));
  document.getElementById('gd-ate').value = gdHojeISO();
  document.getElementById('gf-data').value = gdHojeISO();
  document.getElementById('gp-data').value = gdHojeISO();
  page.dataset.pronto = '1';
}

// abrirGestao(): chamada por navigate('gestao') em ui.js.
async function abrirGestao() {
  if (!gestaoLiberada) return;
  prepararGestao();
  renderGestao();
  if (await loadGestao()) renderGestao();
}

// Sugestões do campo "Dependência externa": lista fixa + nomes já usados.
function atualizarSugestoesTerceiros() {
  const dl = document.getElementById('gestao-terceiros');
  if (!dl) return;
  const usados = [...allFeitos, ...allPlano].map(x => x.dependencia_externa).filter(Boolean);
  const nomes = [...new Set([...GESTAO_TERCEIROS, ...usados])].sort((a, b) => a.localeCompare(b, 'pt-BR'));
  dl.replaceChildren(...nomes.map(n => new Option(n, n)));
}

// renderGestao(): indicadores + listas. Chamada ao abrir, ao filtrar e
// depois de cada gravação.
function renderGestao() {
  if (!gestaoLiberada) return;
  const intervalo = lerIntervaloDatas('gd');

  // Demandas ativas: tudo que ainda não foi concluído (qualquer data).
  const feitosAtivos = allFeitos.filter(f => f.status !== 'Concluído');
  const planoAtivo   = allPlano.filter(p => p.status !== 'Concluído');
  setText('gd-stat-ativas', feitosAtivos.length + planoAtivo.length);
  setText('gd-stat-ativas-sub', `${feitosAtivos.length} feito(s) · ${planoAtivo.length} do plano`);

  // Aguardando terceiros (qualquer data): feitos e tarefas paradas.
  const aguardando = [
    ...allFeitos.filter(f => f.status === 'Aguardando Terceiro'),
    ...allPlano.filter(p => p.status === 'Bloqueado/Terceiro'),
  ];
  const topTerc = gdContarPor(aguardando, x => x.dependencia_externa || 'Não informado')[0];
  setText('gd-stat-terceiros', aguardando.length);
  setText('gd-stat-terceiros-sub', topTerc ? `Mais: ${topTerc[0]} (${topTerc[1]})` : 'Nada parado');

  // Tempo investido nos feitos do período escolhido.
  const feitosPeriodo = allFeitos.filter(f => dentroDoIntervalo(gdDataTs(f.data), intervalo));
  const minutos = feitosPeriodo.reduce((s, f) => s + (f.tempo_min || 0), 0);
  setText('gd-stat-tempo', gdFmtTempo(minutos));
  setText('gd-stat-tempo-sub', `${feitosPeriodo.length} registro(s) no período`);

  // Conclusão do plano de ação no período.
  const planoPeriodo = allPlano.filter(p => planoNoIntervalo(p, intervalo));
  const concluidas = planoPeriodo.filter(p => p.status === 'Concluído').length;
  setText('gd-stat-plano', planoPeriodo.length ? Math.round(concluidas / planoPeriodo.length * 100) + '%' : '–');
  setText('gd-stat-plano-sub', `${concluidas} de ${planoPeriodo.length} tarefa(s)`);

  atualizarSugestoesTerceiros();
  renderFeitos(intervalo);
  renderPlano(intervalo);
}

// Cartão "Aguardando terceiros": mostra só o que está parado, sem data.
function filtrarGestaoAguardando() {
  document.getElementById('gd-de').value  = '';
  document.getElementById('gd-ate').value = '';
  document.getElementById('gf-f-status').value = 'Aguardando Terceiro';
  document.getElementById('gp-f-status').value = 'Bloqueado/Terceiro';
  renderGestao();
  toast('Mostrando tudo que aguarda terceiros (sem filtro de data).', 'info');
}

// <select> de edição rápida do status, dentro da tabela.
function gdSelectStatus(tipo, item, lista) {
  return `<select class="filter-select gd-status-sel ${GESTAO_BADGE[item.status] || ''}" aria-label="Alterar status"
            onchange="mudarStatusGestao('${tipo}', '${item.id}', this.value)">
      ${lista.map(s => `<option${s === item.status ? ' selected' : ''}>${esc(s)}</option>`).join('')}
    </select>`;
}

// ── Diário de Feitos ──
function filtrarFeitos(intervalo) {
  const busca = gdVal('gf-busca').trim().toLocaleLowerCase('pt-BR');
  const cat   = gdVal('gf-f-categoria');
  const st    = gdVal('gf-f-status');
  return allFeitos.filter(f => {
    if (!dentroDoIntervalo(gdDataTs(f.data), intervalo)) return false;
    if (cat && f.categoria !== cat) return false;
    if (st && f.status !== st) return false;
    if (busca && ![f.titulo, f.impacto, f.dependencia_externa, f.categoria]
      .some(v => String(v || '').toLocaleLowerCase('pt-BR').includes(busca))) return false;
    return true;
  });
}

function renderFeitos(intervalo = lerIntervaloDatas('gd')) {
  const body = document.getElementById('gf-table-body');
  if (!body) return;
  const list = filtrarFeitos(intervalo);
  const minutos = list.reduce((s, f) => s + (f.tempo_min || 0), 0);
  setText('gf-count', `${list.length} registro(s) · ${gdFmtTempo(minutos)}`);
  if (!list.length) {
    body.innerHTML = `<tr><td colspan="7" style="text-align:center;padding:32px;color:var(--fg3)">${gestaoCarregada ? 'Nenhum feito no período e filtros escolhidos.' : '<div class="spinner" style="margin:0 auto"></div>'}</td></tr>`;
    return;
  }
  body.innerHTML = list.map(f => `
    <tr>
      <td data-sort-value="${esc(f.data)}" style="white-space:nowrap">${gdFmtData(f.data)}</td>
      <td class="wrap" style="min-width:220px">
        <strong>${esc(f.titulo)}</strong>
        ${f.impacto ? `<div style="font-size:12px;color:var(--fg3);margin-top:2px">${esc(f.impacto)}</div>` : ''}
      </td>
      <td>${esc(f.categoria)}</td>
      <td>${esc(f.dependencia_externa || '–')}</td>
      <td data-sort-value="${f.tempo_min || 0}" style="white-space:nowrap">${gdFmtTempo(f.tempo_min)}</td>
      <td data-sort-value="${esc(f.status)}">${gdSelectStatus('feito', f, GESTAO_STATUS_FEITO)}</td>
      <td style="white-space:nowrap">
        <button class="btn btn-ghost btn-sm" onclick="editFeito('${f.id}')">Editar</button>
        <button class="btn btn-ghost btn-sm" style="color:var(--danger)" onclick="deleteFeito('${f.id}')">Excluir</button>
      </td>
    </tr>`).join('');
}

// Volta o formulário de feitos para "novo registro". Mantém a data e a
// categoria para agilizar vários lançamentos seguidos.
function cancelarEdicaoFeito() {
  const data = gdVal('gf-data') || gdHojeISO();
  const cat  = gdVal('gf-categoria');
  document.getElementById('form-feito').reset();
  document.getElementById('gf-id').value = '';
  document.getElementById('gf-data').value = data;
  if (cat) document.getElementById('gf-categoria').value = cat;
  document.getElementById('btn-gf-salvar').textContent = 'Registrar feito';
  document.getElementById('btn-gf-cancelar').hidden = true;
}

function editFeito(id) {
  const f = allFeitos.find(x => x.id === id);
  if (!f) { toast('Registro não encontrado.', 'err'); return; }
  document.getElementById('gf-id').value        = f.id;
  document.getElementById('gf-data').value      = f.data || gdHojeISO();
  document.getElementById('gf-titulo').value    = f.titulo || '';
  document.getElementById('gf-categoria').value = f.categoria;
  document.getElementById('gf-terceiro').value  = f.dependencia_externa || '';
  document.getElementById('gf-tempo').value     = f.tempo_min || 0;
  document.getElementById('gf-status').value    = f.status;
  document.getElementById('gf-impacto').value   = f.impacto || '';
  document.getElementById('btn-gf-salvar').textContent = 'Salvar alterações';
  document.getElementById('btn-gf-cancelar').hidden = false;
  document.getElementById('form-feito').scrollIntoView({ behavior: 'smooth', block: 'center' });
  document.getElementById('gf-titulo').focus({ preventScroll: true });
}

async function submitFeito(event) {
  event.preventDefault();
  if (!gestaoLiberada) return;
  const id = gdVal('gf-id');
  const tempo = parseInt(gdVal('gf-tempo'), 10);
  const payload = {
    data:                gdVal('gf-data') || gdHojeISO(),
    titulo:              gdVal('gf-titulo').trim(),
    categoria:           gdVal('gf-categoria'),
    dependencia_externa: gdVal('gf-terceiro').trim() || null,
    tempo_min:           Number.isFinite(tempo) ? Math.min(Math.max(tempo, 0), 1440) : 0,
    status:              gdVal('gf-status'),
    impacto:             gdVal('gf-impacto').trim() || null,
  };
  if (!payload.titulo) { toast('Informe o título da atividade.', 'err'); return; }

  const btn = document.getElementById('btn-gf-salvar');
  btn.disabled = true;
  try {
    const q = id
      ? supa.from('gestao_feitos').update(payload).eq('id', id)
      : supa.from('gestao_feitos').insert(payload);
    const { data, error } = await q.select().single();
    if (error) throw error;
    allFeitos = allFeitos.filter(x => x.id !== data.id);
    allFeitos.push(data);
    gdOrdenarFeitos();
    toast(id ? 'Feito atualizado!' : 'Feito registrado!', 'ok');
    cancelarEdicaoFeito();
    renderGestao();
    document.getElementById('gf-titulo').focus();
  } catch (e) {
    console.error('submitFeito:', e);
    toast('Erro ao salvar: ' + e.message, 'err');
  } finally {
    btn.disabled = false;
  }
}

async function deleteFeito(id) {
  const f = allFeitos.find(x => x.id === id);
  if (!f || !confirm(`Excluir o registro "${f.titulo}"?`)) return;
  try {
    const { error } = await supa.from('gestao_feitos').delete().eq('id', id);
    if (error) throw error;
    allFeitos = allFeitos.filter(x => x.id !== id);
    if (gdVal('gf-id') === id) cancelarEdicaoFeito();
    toast('Registro excluído.', 'ok');
    renderGestao();
  } catch (e) {
    console.error('deleteFeito:', e);
    toast('Erro ao excluir: ' + e.message, 'err');
  }
}

// ── Plano de Ação ──
function filtrarPlano(intervalo) {
  const escopo = gdVal('gp-f-escopo');
  const st     = gdVal('gp-f-status');
  return allPlano
    .filter(p => planoNoIntervalo(p, intervalo)
      && (!escopo || p.escopo === escopo)
      && (!st || p.status === st))
    // Pendentes primeiro, depois prioridade e data.
    .sort((a, b) =>
      (a.status === 'Concluído') - (b.status === 'Concluído')
      || (PRIO_ORDER[a.prioridade] ?? 9) - (PRIO_ORDER[b.prioridade] ?? 9)
      || (a.data_ref || '').localeCompare(b.data_ref || ''));
}

function renderPlano(intervalo = lerIntervaloDatas('gd')) {
  const body = document.getElementById('gp-table-body');
  if (!body) return;
  const list = filtrarPlano(intervalo);
  const concl = list.filter(p => p.status === 'Concluído').length;
  setText('gp-count', `${list.length} tarefa(s) · ${concl} concluída(s)`);
  if (!list.length) {
    body.innerHTML = `<tr><td colspan="7" style="text-align:center;padding:32px;color:var(--fg3)">${gestaoCarregada ? 'Nenhuma tarefa no período e filtros escolhidos.' : '<div class="spinner" style="margin:0 auto"></div>'}</td></tr>`;
    return;
  }
  body.innerHTML = list.map(p => `
    <tr${p.status === 'Concluído' ? ' class="gd-concluido"' : ''}>
      <td><span class="badge ${p.escopo === 'Mensal' ? 'badge-media' : 'badge-baixa'}">${esc(p.escopo)}</span></td>
      <td data-sort-value="${esc(p.data_ref)}" style="white-space:nowrap">${esc(gdFmtRef(p))}</td>
      <td class="wrap" style="min-width:220px">
        <strong>${esc(p.titulo)}</strong>
        ${p.observacao ? `<div style="font-size:12px;color:var(--fg3);margin-top:2px">${esc(p.observacao)}</div>` : ''}
      </td>
      <td data-sort-value="${PRIO_ORDER[p.prioridade] ?? 9}">${prioBadge(p.prioridade)}</td>
      <td>${esc(p.dependencia_externa || '–')}</td>
      <td data-sort-value="${esc(p.status)}">${gdSelectStatus('plano', p, GESTAO_STATUS_PLANO)}</td>
      <td style="white-space:nowrap">
        <button class="btn btn-ghost btn-sm" onclick="editPlano('${p.id}')">Editar</button>
        <button class="btn btn-ghost btn-sm" style="color:var(--danger)" onclick="deletePlano('${p.id}')">Excluir</button>
      </td>
    </tr>`).join('');
}

// No escopo Mensal a data gravada é sempre o dia 1 do mês.
function gdDataRef(escopo, iso) {
  const d = iso || gdHojeISO();
  return escopo === 'Mensal' ? `${d.slice(0, 7)}-01` : d;
}

// Grava uma tarefa (nova ou editada) e atualiza a memória.
async function gdSalvarPlano(id, payload) {
  const q = id
    ? supa.from('gestao_plano').update(payload).eq('id', id)
    : supa.from('gestao_plano').insert(payload);
  const { data, error } = await q.select().single();
  if (error) throw error;
  allPlano = allPlano.filter(x => x.id !== data.id);
  allPlano.push(data);
}

// Formulário rápido de nova tarefa (na própria aba).
async function submitPlanoRapido(event) {
  event.preventDefault();
  if (!gestaoLiberada) return;
  const escopo = gdVal('gp-escopo') || 'Diário';
  const payload = {
    escopo,
    data_ref:            gdDataRef(escopo, gdVal('gp-data')),
    titulo:              gdVal('gp-titulo').trim(),
    prioridade:          gdVal('gp-prioridade') || 'Média',
    status:              'A Fazer',
    dependencia_externa: gdVal('gp-terceiro').trim() || null,
    observacao:          gdVal('gp-obs').trim() || null,
  };
  if (!payload.titulo) { toast('Informe a tarefa.', 'err'); return; }
  const btn = document.getElementById('btn-gp-salvar');
  btn.disabled = true;
  try {
    await gdSalvarPlano(null, payload);
    toast('Tarefa adicionada!', 'ok');
    ['gp-titulo', 'gp-terceiro', 'gp-obs'].forEach(i => { document.getElementById(i).value = ''; });
    renderGestao();
    document.getElementById('gp-titulo').focus();
  } catch (e) {
    console.error('submitPlanoRapido:', e);
    toast('Erro ao salvar tarefa: ' + e.message, 'err');
  } finally {
    btn.disabled = false;
  }
}

// Janela de edição completa da tarefa.
function editPlano(id) {
  const p = allPlano.find(x => x.id === id);
  if (!p) { toast('Tarefa não encontrada.', 'err'); return; }
  document.getElementById('gpm-id').value         = p.id;
  document.getElementById('gpm-titulo').value     = p.titulo || '';
  document.getElementById('gpm-escopo').value     = p.escopo;
  document.getElementById('gpm-data').value       = p.data_ref || gdHojeISO();
  document.getElementById('gpm-prioridade').value = p.prioridade;
  document.getElementById('gpm-status').value     = p.status;
  document.getElementById('gpm-terceiro').value   = p.dependencia_externa || '';
  document.getElementById('gpm-obs').value        = p.observacao || '';
  openModal('modal-plano');
}

async function submitPlanoModal(event) {
  event.preventDefault();
  if (!gestaoLiberada) return;
  const id = gdVal('gpm-id');
  const escopo = gdVal('gpm-escopo') || 'Diário';
  const payload = {
    escopo,
    data_ref:            gdDataRef(escopo, gdVal('gpm-data')),
    titulo:              gdVal('gpm-titulo').trim(),
    prioridade:          gdVal('gpm-prioridade'),
    status:              gdVal('gpm-status'),
    dependencia_externa: gdVal('gpm-terceiro').trim() || null,
    observacao:          gdVal('gpm-obs').trim() || null,
  };
  if (!payload.titulo) { toast('Informe a tarefa.', 'err'); return; }
  const btn = document.getElementById('btn-gpm-salvar');
  btn.disabled = true;
  try {
    await gdSalvarPlano(id, payload);
    toast('Tarefa atualizada!', 'ok');
    closeModal('modal-plano');
    renderGestao();
  } catch (e) {
    console.error('submitPlanoModal:', e);
    toast('Erro ao salvar tarefa: ' + e.message, 'err');
  } finally {
    btn.disabled = false;
  }
}

async function deletePlano(id) {
  const p = allPlano.find(x => x.id === id);
  if (!p || !confirm(`Excluir a tarefa "${p.titulo}"?`)) return;
  try {
    const { error } = await supa.from('gestao_plano').delete().eq('id', id);
    if (error) throw error;
    allPlano = allPlano.filter(x => x.id !== id);
    toast('Tarefa excluída.', 'ok');
    renderGestao();
  } catch (e) {
    console.error('deletePlano:', e);
    toast('Erro ao excluir: ' + e.message, 'err');
  }
}

// Edição rápida do status pelo seletor da tabela (feitos e plano).
async function mudarStatusGestao(tipo, id, status) {
  if (!gestaoLiberada) return;
  const tabela = tipo === 'feito' ? 'gestao_feitos' : 'gestao_plano';
  try {
    const { data, error } = await supa.from(tabela).update({ status }).eq('id', id).select().single();
    if (error) throw error;
    if (tipo === 'feito') allFeitos = allFeitos.map(x => x.id === id ? data : x);
    else allPlano = allPlano.map(x => x.id === id ? data : x);
    toast('Status atualizado.', 'ok');
  } catch (e) {
    console.error('mudarStatusGestao:', e);
    toast('Erro ao mudar o status: ' + e.message, 'err');
  }
  renderGestao(); // em caso de erro, volta o seletor ao valor gravado
}

// ═════════════════════════════════════════
// Relatório Executivo (dentro de Relatórios)
// ═════════════════════════════════════════
// Intervalo do relatório: dia, semana (segunda a domingo) ou mês da data
// de referência. Devolve { de, ate, label } (de/ate em milissegundos).
function relExecIntervalo() {
  const tipo = gdVal('re-tipo') || 'semanal';
  const d = new Date(`${gdVal('re-data') || gdHojeISO()}T00:00:00`);
  let ini, fim, label;
  if (tipo === 'diario') {
    ini = new Date(d); fim = new Date(d);
    label = `Diário · ${d.toLocaleDateString('pt-BR')}`;
  } else if (tipo === 'mensal') {
    ini = new Date(d.getFullYear(), d.getMonth(), 1);
    fim = new Date(d.getFullYear(), d.getMonth() + 1, 0);
    label = `Mensal · ${d.toLocaleDateString('pt-BR', { month: 'long', year: 'numeric' })}`;
  } else {
    ini = new Date(d); ini.setDate(d.getDate() - (d.getDay() + 6) % 7);
    fim = new Date(ini); fim.setDate(ini.getDate() + 6);
    label = `Semanal · ${ini.toLocaleDateString('pt-BR')} a ${fim.toLocaleDateString('pt-BR')}`;
  }
  return {
    de:  ini.getTime(),
    ate: new Date(fim.getFullYear(), fim.getMonth(), fim.getDate(), 23, 59, 59, 999).getTime(),
    label,
  };
}

// Todos os números e listas do relatório executivo.
function computeRelExec() {
  const iv   = relExecIntervalo();
  const cat  = gdVal('re-categoria');
  const terc = gdVal('re-terceiro');
  const tercOk = x => !terc || (x.dependencia_externa || '') === terc;

  const feitos = allFeitos.filter(f => dentroDoIntervalo(gdDataTs(f.data), iv) && (!cat || f.categoria === cat) && tercOk(f));
  const plano  = allPlano.filter(p => planoNoIntervalo(p, iv) && tercOk(p));

  // Chamados: abertos no período; concluídos no período (pela última
  // atualização, que é quando o status mudou para Resolvido/Fechado).
  const chamadosAbertos    = allChamados.filter(c => dentroDoIntervalo(c.criadoEm, iv));
  const chamadosConcluidos = allChamados.filter(c => isConcluido(c) && dentroDoIntervalo(c.atualizadoEm, iv));
  const chamadosPendentes  = chamadosAbertos.filter(c => !isConcluido(c) && c.status !== 'Cancelado');

  const minutos     = feitos.reduce((s, f) => s + (f.tempo_min || 0), 0);
  const planoConcl  = plano.filter(p => p.status === 'Concluído').length;
  const pctPlano    = plano.length ? Math.round(planoConcl / plano.length * 100) : null;

  // Gargalos: o que está parado esperando terceiros AGORA (qualquer data,
  // respeitando os filtros de categoria/terceiro) + o tempo gasto com
  // cada terceiro no período.
  const parados = [
    ...allFeitos.filter(f => f.status === 'Aguardando Terceiro' && (!cat || f.categoria === cat) && tercOk(f)),
    ...allPlano.filter(p => p.status === 'Bloqueado/Terceiro' && tercOk(p)),
  ];
  const mapa = new Map();
  const linha = nome => {
    if (!mapa.has(nome)) mapa.set(nome, { terceiro: nome, aguardando: 0, noPeriodo: 0, minutos: 0, maisAntigo: null });
    return mapa.get(nome);
  };
  [...feitos, ...plano].filter(x => x.dependencia_externa).forEach(x => {
    const g = linha(x.dependencia_externa);
    g.noPeriodo++;
    g.minutos += x.tempo_min || 0;
  });
  parados.forEach(x => {
    const g = linha(x.dependencia_externa || 'Não informado');
    g.aguardando++;
    const ts = gdDataTs(x.data || x.data_ref);
    if (ts && (g.maisAntigo === null || ts < g.maisAntigo)) g.maisAntigo = ts;
  });
  const gargalos = [...mapa.values()].sort((a, b) => b.aguardando - a.aguardando || b.minutos - a.minutos);

  return {
    iv, cat, terc, feitos, plano, chamadosAbertos, chamadosConcluidos, chamadosPendentes,
    minutos, planoConcl, pctPlano, parados, gargalos,
  };
}

// Dias desde uma data (para "parado há X dias").
const gdDiasDesde = ts => ts ? Math.max(0, Math.floor((Date.now() - ts) / 864e5)) : null;

// Prepara filtros do relatório (só na primeira vez).
function prepararRelExec() {
  const sec = document.getElementById('rel-exec');
  if (!sec || sec.dataset.pronto) return;
  gdOpcoes('re-categoria', GESTAO_CATEGORIAS, 'Toda categoria (feitos)');
  document.getElementById('re-data').value = gdHojeISO();
  sec.dataset.pronto = '1';
}

// abrirRelExecutivo(): chamada por navigate('relatorios') em ui.js.
async function abrirRelExecutivo() {
  if (!gestaoLiberada) return;
  prepararRelExec();
  renderRelExecutivo();
  if (await loadGestao({ silencioso: gestaoCarregada })) renderRelExecutivo();
}

function renderRelExecutivo() {
  if (!gestaoLiberada) return;
  // Opções de terceiro: todos os nomes já usados nos registros.
  const usados = [...new Set([...allFeitos, ...allPlano].map(x => x.dependencia_externa).filter(Boolean))]
    .sort((a, b) => a.localeCompare(b, 'pt-BR'));
  gdOpcoes('re-terceiro', usados, 'Todo terceiro/fornecedor');

  const r = computeRelExec();
  const filtros = [r.cat && `Categoria: ${r.cat}`, r.terc && `Terceiro: ${r.terc}`].filter(Boolean).join(' · ');
  setText('re-periodo-label', `${r.iv.label}${filtros ? ' · ' + filtros : ''} · gerado em ${new Date().toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' })}`);

  setText('re-stat-chamados', r.chamadosAbertos.length);
  setText('re-stat-chamados-sub', `${r.chamadosConcluidos.length} concluído(s) · ${r.chamadosPendentes.length} pendente(s)`);
  setText('re-stat-feitos', r.feitos.length);
  setText('re-stat-feitos-sub', `${gdFmtTempo(r.minutos)} investidos`);
  setText('re-stat-plano', r.pctPlano === null ? '–' : r.pctPlano + '%');
  setText('re-stat-plano-sub', `${r.planoConcl} de ${r.plano.length} tarefa(s)`);
  setText('re-stat-gargalos', r.parados.length);
  const top = r.gargalos.find(g => g.aguardando > 0);
  setText('re-stat-gargalos-sub', top ? `Mais: ${top.terceiro} (${top.aguardando})` : 'Nada parado');

  renderBars('re-cham-bars',   gdContarPor(r.chamadosAbertos, c => c.categoria || 'Outro'), 'var(--accent)');
  renderBars('re-feitos-bars', gdContarPor(r.feitos, f => f.categoria), 'var(--success)');

  const vazio = txt => `<div class="empty-state" style="padding:16px"><p>${txt}</p></div>`;

  document.getElementById('re-gargalos').innerHTML = !r.gargalos.length ? vazio('Nenhuma dependência de terceiros no período.') : `
    <div class="table-wrap"><table>
      <thead><tr><th>Terceiro / Fornecedor</th><th>Aguardando agora</th><th>Parado há</th><th>Itens no período</th><th>Tempo no período</th></tr></thead>
      <tbody>${r.gargalos.map(g => {
        const dias = gdDiasDesde(g.maisAntigo);
        return `<tr>
          <td><strong>${esc(g.terceiro)}</strong></td>
          <td data-sort-value="${g.aguardando}">${g.aguardando ? `<span style="color:var(--danger);font-weight:700">${g.aguardando}</span>` : '–'}</td>
          <td data-sort-value="${dias ?? -1}">${dias === null ? '–' : `${dias} dia(s)`}</td>
          <td>${g.noPeriodo}</td>
          <td data-sort-value="${g.minutos}">${gdFmtTempo(g.minutos)}</td>
        </tr>`;
      }).join('')}</tbody>
    </table></div>`;

  const planoOrd = [...r.plano].sort((a, b) =>
    (a.status === 'Concluído') - (b.status === 'Concluído') || (PRIO_ORDER[a.prioridade] ?? 9) - (PRIO_ORDER[b.prioridade] ?? 9));
  document.getElementById('re-plano').innerHTML = !planoOrd.length ? vazio('Nenhuma tarefa no período.') : `
    <div class="table-wrap"><table>
      <thead><tr><th>Escopo</th><th>Referência</th><th>Tarefa</th><th>Prioridade</th><th>Terceiro</th><th>Status</th></tr></thead>
      <tbody>${planoOrd.map(p => `<tr>
        <td>${esc(p.escopo)}</td>
        <td data-sort-value="${esc(p.data_ref)}" style="white-space:nowrap">${esc(gdFmtRef(p))}</td>
        <td class="wrap" style="min-width:200px">${esc(p.titulo)}${p.observacao ? `<div style="font-size:12px;color:var(--fg3)">${esc(p.observacao)}</div>` : ''}</td>
        <td>${prioBadge(p.prioridade)}</td>
        <td>${esc(p.dependencia_externa || '–')}</td>
        <td><span class="badge ${GESTAO_BADGE[p.status] || ''}">${esc(p.status)}</span></td>
      </tr>`).join('')}</tbody>
    </table></div>`;

  document.getElementById('re-feitos').innerHTML = !r.feitos.length ? vazio('Nenhum feito registrado no período.') : `
    <div class="table-wrap"><table>
      <thead><tr><th>Data</th><th>Atividade</th><th>Categoria</th><th>Terceiro</th><th>Tempo</th><th>Status</th></tr></thead>
      <tbody>${r.feitos.map(f => `<tr>
        <td data-sort-value="${esc(f.data)}" style="white-space:nowrap">${gdFmtData(f.data)}</td>
        <td class="wrap" style="min-width:200px">${esc(f.titulo)}${f.impacto ? `<div style="font-size:12px;color:var(--fg3)">${esc(f.impacto)}</div>` : ''}</td>
        <td>${esc(f.categoria)}</td>
        <td>${esc(f.dependencia_externa || '–')}</td>
        <td data-sort-value="${f.tempo_min || 0}" style="white-space:nowrap">${gdFmtTempo(f.tempo_min)}</td>
        <td><span class="badge ${GESTAO_BADGE[f.status] || ''}">${esc(f.status)}</span></td>
      </tr>`).join('')}</tbody>
    </table></div>`;
}

// ── Exportações do relatório executivo ──
// Nome base do arquivo, ex.: "relatorio_executivo_semanal_2026-12-15".
const relExecArquivo = () => `relatorio_executivo_${gdVal('re-tipo') || 'semanal'}_${fileDateStamp()}`;

// CSV: uma tabela única com feitos, tarefas do plano e chamados do período.
function exportRelExecCSV() {
  if (!gestaoLiberada) return;
  const r = computeRelExec();
  const header = ['Tipo', 'Data / Referência', 'Título', 'Categoria / Escopo', 'Terceiro / Fornecedor', 'Status', 'Prioridade', 'Tempo (min)', 'Observação / Impacto'];
  const rows = [
    ...r.feitos.map(f => ['Feito', gdFmtData(f.data), f.titulo, f.categoria, f.dependencia_externa || '', f.status, '', f.tempo_min || 0, f.impacto || '']),
    ...r.plano.map(p => [`Plano (${p.escopo})`, gdFmtRef(p), p.titulo, p.escopo, p.dependencia_externa || '', p.status, p.prioridade, '', p.observacao || '']),
    ...r.chamadosAbertos.map(c => ['Chamado', fmtDate(c.criadoEm), `#${protocoloChamado(c)} ${c.assunto || ''}`, c.categoria || '', '', c.status, c.prioridade || '', '', c.loja || '']),
  ];
  if (!rows.length) { toast('Nada para exportar no período.', 'info'); return; }
  downloadCSV(`${relExecArquivo()}.csv`, header, rows);
  toast(`${rows.length} linha(s) exportada(s).`, 'ok');
}

// Excel: abas Resumo, Gargalos, Feitos, Plano de Ação e Chamados.
async function exportRelExecExcel() {
  if (!gestaoLiberada) return;
  const r = computeRelExec();
  try {
    await downloadXLSX(`${relExecArquivo()}.xlsx`, [
      {
        name: 'Resumo', widths: [38, 60],
        header: ['Indicador', 'Valor'],
        rows: [
          ['Período', r.iv.label],
          ['Filtro de categoria (feitos)', r.cat || 'Todas'],
          ['Filtro de terceiro/fornecedor', r.terc || 'Todos'],
          ['Chamados abertos no período', r.chamadosAbertos.length],
          ['Chamados concluídos no período', r.chamadosConcluidos.length],
          ['Chamados abertos ainda pendentes', r.chamadosPendentes.length],
          ['Feitos registrados', r.feitos.length],
          ['Tempo investido (min)', r.minutos],
          ['Tempo investido', gdFmtTempo(r.minutos)],
          ['Tarefas do plano no período', r.plano.length],
          ['Tarefas concluídas', r.planoConcl],
          ['Conclusão do plano (%)', r.pctPlano === null ? '–' : r.pctPlano],
          ['Itens aguardando terceiros (agora)', r.parados.length],
        ],
      },
      {
        name: 'Gargalos', widths: [30, 18, 16, 18, 18],
        header: ['Terceiro / Fornecedor', 'Aguardando agora', 'Parado há (dias)', 'Itens no período', 'Tempo no período (min)'],
        rows: r.gargalos.map(g => [g.terceiro, g.aguardando, gdDiasDesde(g.maisAntigo) ?? '', g.noPeriodo, g.minutos]),
      },
      {
        name: 'Feitos', widths: [12, 44, 22, 24, 12, 20, 50],
        header: ['Data', 'Atividade', 'Categoria', 'Terceiro / Fornecedor', 'Tempo (min)', 'Status', 'Impacto / Observação'],
        rows: r.feitos.map(f => [gdFmtData(f.data), f.titulo, f.categoria, f.dependencia_externa || '', f.tempo_min || 0, f.status, f.impacto || '']),
      },
      {
        name: 'Plano de Ação', widths: [10, 18, 44, 12, 24, 20, 50],
        header: ['Escopo', 'Referência', 'Tarefa', 'Prioridade', 'Terceiro / Fornecedor', 'Status', 'Observação'],
        rows: r.plano.map(p => [p.escopo, gdFmtRef(p), p.titulo, p.prioridade, p.dependencia_externa || '', p.status, p.observacao || '']),
      },
      {
        name: 'Chamados', widths: [14, 18, 44, 22, 18, 12, 20],
        header: ['Protocolo', 'Aberto em', 'Assunto', 'Categoria', 'Loja', 'Prioridade', 'Status'],
        rows: r.chamadosAbertos.map(c => [protocoloChamado(c), fmtDate(c.criadoEm), c.assunto || '', c.categoria || '', c.loja || '', c.prioridade || '', c.status || '']),
      },
    ]);
    toast('Relatório executivo exportado.', 'ok');
  } catch (e) {
    console.error('exportRelExecExcel:', e);
    toast('Erro ao exportar: ' + e.message, 'err');
  }
}

// PDF / impressão: imprime só o bloco do relatório executivo, em fundo
// claro (regras "print-exec" no styles.css). No diálogo de impressão,
// escolha "Salvar como PDF" para gerar o arquivo.
function imprimirRelExecutivo() {
  if (!gestaoLiberada) return;
  renderRelExecutivo();
  const root = document.documentElement;
  const limpar = () => {
    root.classList.remove('print-exec');
    window.removeEventListener('afterprint', limpar);
  };
  root.classList.add('print-exec');
  window.addEventListener('afterprint', limpar);
  window.print();
}
