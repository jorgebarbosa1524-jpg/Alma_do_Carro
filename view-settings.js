/** Configurações: motorista, aparência, orientação, assistente, IA/privacidade, OBD2, alertas, dados. */
import { ACCENTS } from './config.js';
import { PERSONALITIES, LEVELS } from './assistant.js';
import { buildAiContext, GEMINI_VOICES, CLAUDE_MODELS } from './ai-service.js';
import { Database } from './database.js';
import { APP } from './config.js';
import { h, ic, card, badge, button, field, input, select, toggle, segmented, modal, toast, confirmDialog, iconButton, clear, guardMotion } from './ui.js';
import { fmtNum, downloadText } from './utils.js';

const row = (title, desc, control) => h('div', { class: 'pref-row' }, h('div', {}, h('strong', {}, title), desc ? h('small', {}, desc) : null), control);

export function mountSettings(root, ctx) {
  const { settings, voice } = ctx;
  const cleanups = [];
  const host = h('div', { class: 'view-settings' });
  const content = h('div', { class: 'settings-content' });
  root.append(host);
  host.append(h('div', { class: 'view-head' }, h('div', {}, h('h1', {}, 'Configurações'), h('p', {}, 'Tudo é salvo automaticamente neste dispositivo.'))), content);

  const lockBanner = h('div', { class: 'banner banner-warn', hidden: true }, ic('lock', 18), h('span', {}, 'Configurações bloqueadas com o veículo em movimento. Pare para alterar.'));
  host.insertBefore(lockBanner, content);
  const applyLock = () => {
    const locked = ctx.motionLocked();
    lockBanner.hidden = !locked;
    content.toggleAttribute('inert', locked);
    content.classList.toggle('is-locked', locked);
  };

  const set = (p) => (v) => settings.set(p, v);
  const num = (p, props = {}) => input({ type: 'number', value: settings.get(p), ...props, on: { change: (e) => settings.set(p, Number(e.target.value)) } });
  const rng = (p, min, max, step) => h('input', { type: 'range', class: 'range', min, max, step, value: settings.get(p), 'aria-label': p, on: { input: (e) => settings.set(p, Number(e.target.value)) } });

  function render() {
    clear(content);
    const s = settings;

    content.append(
      card('Motorista', { iconName: 'user' }, field('Nome', input({ value: s.get('driver.name', ''), placeholder: 'Como o carro chama você (fica só neste dispositivo)', on: { change: (e) => s.set('driver.name', e.target.value.trim()) } }))),

      card('Aparência', { iconName: 'palette' },
        row('Painel', 'Painel 1: velocímetro e conta-giros. Painel 2: estilo central, números grandes e atalhos embaixo.', segmented([['v1', 'Painel 1'], ['v2', 'Painel 2']], s.get('layout.panel') || 'v1', set('layout.panel'))),
        row('Tema do painel', 'Neon e Esportivo: mostradores redondos e fundo animado. Clássico: o visual de antes.', segmented([['neon', 'Neon azul'], ['esportivo', 'Esportivo'], ['classico', 'Clássico']], s.get('appearance.preset') || 'neon', set('appearance.preset'))),
        row('Tema', 'Automático segue o sistema.', segmented([['dark', 'Escuro'], ['light', 'Claro'], ['auto', 'Automático']], s.get('appearance.theme'), set('appearance.theme'))),
        row('Cor de destaque', null, h('div', { class: 'swatches' }, Object.entries(ACCENTS).map(([id, a]) => h('button', { type: 'button', class: `swatch ${s.get('appearance.accent') === id ? 'on' : ''}`, style: { background: `linear-gradient(135deg, ${a.a}, ${a.b})` }, 'aria-label': a.label, title: a.label, on: { click: () => { s.set('appearance.accent', id); render(); } } }))))),

      card('Tela e navegação', { iconName: 'sliders' },
        row('Orientação', 'Automática segue o aparelho. Forçar escolhe o arranjo de tela (e tenta travar a rotação onde o navegador permite).', segmented([['auto', 'Automática'], ['landscape', 'Horizontal'], ['portrait', 'Vertical']], s.get('layout.orientation'), set('layout.orientation'))),
        row('Barra de navegação recolhida', 'Deixa só uma seta discreta para reabrir.', toggle(s.get('layout.navCollapsed'), set('layout.navCollapsed'))),
        row('Unidade de consumo', null, segmented([['kml', 'km/L'], ['l100', 'L/100 km']], s.get('display.consumptionUnit'), set('display.consumptionUnit'))),
        row('Escala do velocímetro', null, select([[180, '0–180 km/h'], [220, '0–220 km/h'], [240, '0–240 km/h'], [300, '0–300 km/h']], String(s.get('display.speedMax')), { on: { change: (e) => s.set('display.speedMax', Number(e.target.value)) } }))),

      assistantCard(),
      aiCard(),
      obdCard(),
      window.BoltNative ? card('Aparelho e conexões', { iconName: 'link' },
        row('Abrir o Wi-Fi quando estiver sem internet', 'Ao abrir o Bolt sem internet, mostra a tela de Wi-Fi para conectar no roteador do celular.', toggle(!!s.get('net.autoOpen', true), (v) => s.set('net.autoOpen', v))),
        window.BoltNative.autoOpen ? row('Abrir o Bolt quando a central ligar', 'Para a multimídia: ao dar a partida (ou a tela acordar) o Bolt abre sozinho. Deixe desligado no celular.', toggle(!!window.BoltNative.autoOpen(), (v) => {
          window.BoltNative.autoOpen(v);
          if (v && !window.BoltNative.canAutoOpen?.()) { toast('Permita "Exibir sobre outros apps" para o Bolt poder abrir sozinho.', 'warn', 7000); window.BoltNative.askOverlay?.(); }
        })) : null,
        row('Saudação ao abrir', 'Ao abrir, o Bolt cumprimenta e pergunta para onde vamos.', toggle(!!s.get('assistant.greetOnOpen', true), (v) => s.set('assistant.greetOnOpen', v))),
        // Android Auto só existe na edição completa (Civic)
        window.BoltNative.aa ? row('Usar no Android Auto', 'Deixe desligado se o Bolt roda direto na multimídia ou no celular. Ligado, ele pode ir para a tela do Android Auto.', toggle(!!window.BoltNative.aa(), (v) => window.BoltNative.aa(v))) : null) : null,
      card('Mapa e avisos da via', { iconName: 'pin' },
        row('Avisos de radar e limite', 'Radares e limite de velocidade do OpenStreetMap (grátis). O Bolt avisa: "Radar de 60 em 400 metros".', toggle(!!s.get('nav.alerts', true), (v) => s.set('nav.alerts', v))),
        row('Falar os avisos', 'Desligado, os avisos só aparecem na tela do mapa.', toggle(!!s.get('nav.alertsVoice', true), (v) => s.set('nav.alertsVoice', v))),
        field('Chave do TomTom (opcional)', input({ type: 'password', value: s.get('nav.tomtomKey', ''), placeholder: 'Para trânsito lento, acidentes, carro quebrado e obras', autocomplete: 'off', on: { change: (e) => s.set('nav.tomtomKey', e.target.value.trim()) } }), { hint: 'Grátis em developer.tomtom.com (crie uma conta e copie a "API Key"). Polícia e avisos da comunidade só existem dentro do Waze.' })),

      card('Alertas', { iconName: 'alert' },
        h('p', { class: 'muted' }, 'Os alertas locais funcionam sem internet e sem o assistente. Limites de temperatura e rotação são definidos por veículo na Garagem.'),
        row('Alertas sonoros', null, toggle(s.get('alerts.sound'), set('alerts.sound'))),
        row('Anunciar alertas por voz', 'Depende do nível de comunicação do assistente.', toggle(s.get('assistant.announceAlerts'), set('assistant.announceAlerts'))),
        row('Falas automáticas', 'Moderado: o Bolt só fala sozinho o que importa (alertas, pausa na viagem longa), com intervalo entre as falas. Silêncio: não fala nada sozinho; alertas continuam na tela. Também no botão do alto-falante no painel.', segmented([['normal', 'Normal'], ['moderado', 'Moderado'], ['alertas', 'Só alertas'], ['silencio', 'Silêncio']], s.get('assistant.autoSpeech') || 'moderado', set('assistant.autoSpeech'))),
        row('Diagnóstico de voz (testes)', 'Mostra no rodapé cada passo da conversa: escuta, o que entendeu, erros e tempo de resposta. Deixe desligado no dia a dia.', toggle(s.get('debug.voiceDiag'), set('debug.voiceDiag'))),
        row('Faróis do carro no painel', 'Efeito VISUAL no desenho do carro. O OBD2 não informa se o farol está aceso; "Com o motor" acende quando o motor está ligado.', segmented([['motor', 'Com o motor'], ['sempre', 'Sempre'], ['nunca', 'Nunca']], s.get('display.headlights') || 'motor', set('display.headlights'))),
        row('Aviso de combustível baixo (%)', null, num('alerts.lowFuelPct', { min: 5, max: 50, step: 1 }))),

      card('Manutenção', { iconName: 'maintenance' },
        row('Avisar quando faltar (km)', 'Margem para marcar um serviço como "próximo".', num('maintenance.warnKm', { min: 0, step: 100 })),
        row('Avisar quando faltar (dias)', null, num('maintenance.warnDays', { min: 0, step: 1 }))),

      card('Segurança ao dirigir', { iconName: 'lock' },
        row('Bloquear telas complexas em movimento', 'Formulários, limpeza de códigos e configurações ficam bloqueados acima da velocidade abaixo. A voz continua disponível.', toggle(s.get('safety.motionLock'), set('safety.motionLock'))),
        row('Velocidade de bloqueio (km/h)', null, num('safety.lockSpeedKmh', { min: 3, max: 30, step: 1 }))),

      dataCard(),
      aboutCard(),
    );
  }

  function assistantCard() {
    const s = settings;
    const voices = voice.ptVoices();
    return card('Assistente', { iconName: 'assistant' },
      row('Assistente ligado', 'Desligar não afeta o monitoramento nem os alertas locais.', toggle(s.get('assistant.enabled'), set('assistant.enabled'))),
      field('Nome do assistente', input({ value: s.get('assistant.name'), maxlength: 20, on: { change: (e) => s.set('assistant.name', e.target.value.trim() || 'Bolt') } }), { hint: 'Também é a palavra de ativação por voz.' }),
      row('Personalidade', PERSONALITIES[s.get('assistant.personality')]?.hint, segmented(Object.entries(PERSONALITIES).map(([k, v]) => [k, v.label]), s.get('assistant.personality'), (v) => { s.set('assistant.personality', v); render(); })),
      row('Nível de comunicação', LEVELS[s.get('assistant.level')]?.hint, segmented(Object.entries(LEVELS).map(([k, v]) => [k, v.label]), s.get('assistant.level'), (v) => { s.set('assistant.level', v); render(); })),
      row('Rosto do assistente', 'Carro falante: a foto do seu carro ganha vida (faróis viram olhos, o para-choque vira boca). Robozinho: os olhos originais.', segmented([['carro', 'Carro falante'], ['robo', 'Robozinho']], s.get('assistant.avatar') || 'carro', (v) => s.set('assistant.avatar', v))),
      row('Comentar sozinho o que acontece', 'Partida, motor frio, calor, bateria, rotação, velocidade, combustível, freada forte e pausas (personalidades Imponente e Debochado).', toggle(s.get('assistant.autoComment'), set('assistant.autoComment'))),
      row('Voz do assistente', voice.ttsSupported ? 'Respostas faladas.' : 'Síntese de voz indisponível neste navegador.', toggle(s.get('assistant.voiceEnabled'), set('assistant.voiceEnabled'))),
      voice.ttsSupported ? h('div', { class: 'form-grid' },
        field('Voz', select([['', 'Automática (pt-BR)'], ...voices.map((v) => [v.name, `${v.name} (${v.lang})`])], s.get('assistant.voiceName'), { on: { change: (e) => s.set('assistant.voiceName', e.target.value) } })),
        field('Velocidade da fala', rng('assistant.rate', 0.6, 1.6, 0.05)),
        field('Tom (esquerda = voz mais grave)', rng('assistant.pitch', 0.05, 1.6, 0.05)),
        field('Volume', rng('assistant.volume', 0, 1, 0.1))) : null,
      voice.ttsSupported ? button({ label: 'Testar voz', icon: 'volume', size: 'sm', onClick: () => {
        const nm = (s.get('driver.name', '') || '').trim();
        voice.lastError = null;
        voice.speak(`Sistemas online. Sou o ${s.get('assistant.name')}, e estou com você${nm ? `, ${nm}` : ''}.`);
        setTimeout(() => {
          if (voice.speaking) return;
          const why = voice.lastError;
          if (why || !voice.ptVoices().length) toast(!voice.ptVoices().length ? 'Nenhuma voz em português encontrada neste aparelho. Nas configurações do Android, instale o "Google Text-to-Speech" e baixe o idioma Português (Brasil).' : `A voz não saiu (${why}). Confira o volume de mídia e o mecanismo de voz do Android.`, 'warn');
        }, 4200);
      } }) : h('p', { class: 'muted' }, 'Este navegador não tem síntese de voz. O texto continua aparecendo no painel.'),
      row('Microfone', voice.sttSupported ? 'A permissão do microfone só é pedida no primeiro toque na tela, quando a escuta por nome está ligada.' : 'Reconhecimento de voz indisponível neste navegador.', toggle(s.get('assistant.micEnabled'), (v) => { if (v && !voice.sttSupported) { toast('Reconhecimento de voz indisponível neste navegador.', 'warn'); render(); return; } s.set('assistant.micEnabled', v); if (!v) voice.stopListening(); })),
      row('Como falar com o Bolt', 'Um toque no rosto do Bolt: ele ouve uma pergunta. Dois toques (ou o botão do microfone): conversa livre, que desliga sozinha quando ninguém fala.', h('span', { class: 'muted' }, 'Só pelo toque')),
      row('Modo espera (protetor de tela)', 'Mostra só a cara do Bolt, para não distrair. Sai com dois toques ou deslizando para cima; também dá para dizer “Bolt, modo espera”.', select([['0', 'Desligado'], ['1', 'Após 1 min'], ['2', 'Após 2 min'], ['3', 'Após 3 min'], ['5', 'Após 5 min'], ['10', 'Após 10 min'], ['15', 'Após 15 min'], ['20', 'Após 20 min'], ['30', 'Após 30 min']], String(s.get('standby.autoMinutes', 15)), { on: { change: (e) => s.set('standby.autoMinutes', Number(e.target.value)) } })),
      row('Abrir na tela de espera', 'Ligado: o Bolt abre direto na tela de espera. Desligado: abre no painel.', toggle(s.get('standby.openOnStart', false), set('standby.openOnStart'))),
      button({ label: 'Entrar no modo espera agora', icon: 'moon', size: 'sm', onClick: () => ctx.standby?.enter() }),
      button({ label: 'Apagar conversa', icon: 'trash', size: 'sm', kind: 'ghost', onClick: async () => { await ctx.assistant.clearHistory(); toast('Conversa apagada.', 'ok'); } }));
  }

  /** O que o Bolt lembra de você (memória do Claude), com opção de apagar. */
  function memoryBox() {
    const box = h('div', { class: 'mem-box' });
    const paint = () => {
      const mem = settings.get('ai.memory', []) || [];
      clear(box).append(h('div', { class: 'mem-head' }, h('strong', {}, `O que o Bolt lembra (${mem.length})`),
        mem.length ? button({ label: 'Apagar tudo', icon: 'trash', kind: 'ghost', size: 'sm', onClick: async () => { if (await confirmDialog({ title: 'Apagar a memória do Bolt?', message: 'Ele esquece tudo o que você contou.', confirmLabel: 'Apagar', danger: true })) { settings.set('ai.memory', []); paint(); } } }) : null));
      if (!mem.length) box.append(h('small', { class: 'muted' }, 'Nada ainda. Conte coisas para ele, tipo "Bolt, lembra que meu filho se chama Gabriel".'));
      else box.append(h('ul', { class: 'mem-list' }, mem.map((f, i) => h('li', {}, h('span', {}, f), iconButton('x', 'Esquecer', () => { const m = [...mem]; m.splice(i, 1); settings.set('ai.memory', m); paint(); })))));
    };
    paint();
    return box;
  }

  function aiCard() {
    const s = settings;
    const result = h('div', { class: 'ai-result muted' }, 'Não verificado.');
    const check = async () => {
      result.textContent = 'Verificando…';
      const hlt = await ctx.ai.check();
      clear(result).append(badge(hlt.ok ? (hlt.ai ? 'IA disponível' : 'Backend ativo, sem chave de IA') : (hlt.provider ? `${hlt.provider} com problema` : 'IA não configurada'), hlt.ai ? 'ok' : 'warn'), h('small', {}, ` ${hlt.reason}`));
    };
    const preview = () => {
      const ctxJson = buildAiContext({ settings: s, engine: ctx.engine, vehicle: ctx.garage.active(), alerts: ctx.alerts.list(), dtcs: ctx.currentDtcs(), maintenance: [] });
      modal({ title: 'O que é enviado à IA', icon: 'shield', size: 'md', body: [h('p', {}, 'Este é o contexto que acompanha cada pergunta (além do texto que você escreve). Placa e VIN nunca são enviados. Com o Claude, vão também a posição aproximada do carro, a rota ativa, a música tocando e as lembranças salvas, para ele poder ajudar de verdade.'), h('pre', { class: 'json-preview' }, JSON.stringify(ctxJson, null, 2))] });
    };
    return card('IA e privacidade', { iconName: 'shield' },
      h('h3', { class: 'set-sub' }, 'Claude: o cérebro do Bolt'),
      h('p', { class: 'muted' }, 'Com a chave do Claude, o Bolt conversa de verdade sobre qualquer assunto, lembra do que você contou e comanda o carro pela conversa: rota, Waze, música e rádio, relatório e checagens. Crie a chave em platform.claude.com (API Keys) e coloque créditos em Billing. A chave fica salva só neste aparelho.'),
      field('Chave da API do Claude', input({ type: 'password', value: s.get('ai.claudeKey', ''), placeholder: 'Cole a chave (começa com sk-ant-…)', autocomplete: 'off', on: { change: (e) => { s.set('ai.claudeKey', e.target.value.trim()); check(); } } })),
      field('Modelo do Claude', select(CLAUDE_MODELS, s.get('ai.claudeModel', '') || 'auto', { on: { change: (e) => s.set('ai.claudeModel', e.target.value) } })),
      memoryBox(),
      h('h3', { class: 'set-sub' }, 'Gemini (alternativa e voz)'),
      h('p', { class: 'muted' }, 'Sem a chave do Claude, a conversa usa o Gemini. A voz do Gemini funciona junto com o Claude: o Claude pensa e o Gemini fala.'),
      field('Chave da API do Gemini', input({ type: 'password', value: s.get('ai.geminiKey', ''), placeholder: 'Cole a chave do Google AI Studio (começa com AIza…)', autocomplete: 'off', on: { change: (e) => { s.set('ai.geminiKey', e.target.value.trim()); check(); } } })),
      field('Modelo do Gemini', input({ value: s.get('ai.geminiModel', ''), placeholder: 'Vazio = Flash mais recente (gemini-flash-latest)', on: { change: (e) => { s.set('ai.geminiModel', e.target.value.trim()); } } })),
      row('Bolt fala com a voz do Gemini', 'Voz mais natural, a mesma do AI Studio. Precisa de internet e da chave acima; sem internet ele usa a voz do aparelho na hora.', toggle(!!s.get('assistant.geminiVoice', false), (v) => s.set('assistant.geminiVoice', v))),
      field('Voz do Gemini', select(GEMINI_VOICES.map(([v, l]) => [v, l]), s.get('assistant.geminiVoiceName', 'Kore'), { on: { change: (e) => s.set('assistant.geminiVoiceName', e.target.value) } })),
      button({ label: 'Ouvir esta voz', icon: 'volume', size: 'sm', onClick: () => {
        if (!s.get('ai.geminiKey', '')) { toast('Cole a chave do Gemini primeiro.', 'warn'); return; }
        const was = s.get('assistant.geminiVoice', false);
        if (!was) s.set('assistant.geminiVoice', true);
        ctx.voice.speak(`Olá${s.get('driver.name', '') ? `, ${s.get('driver.name', '')}` : ''}! Eu sou o ${s.get('assistant.name', 'Bolt')}, com a voz ${s.get('assistant.geminiVoiceName', 'Kore')} do Gemini.`);
        if (!was) setTimeout(() => s.set('assistant.geminiVoice', false), 200);
      } }),
      field('URL do backend (opcional, só sem chave do Gemini)', input({ value: s.get('ai.backendUrl'), placeholder: 'Vazio = não usa backend', on: { change: (e) => { s.set('ai.backendUrl', e.target.value.trim()); } } })),
      h('div', { class: 'row-actions' }, button({ label: 'Testar conexão', icon: 'refresh', size: 'sm', onClick: check }), result),
      h('h4', {}, 'O que pode ser enviado'),
      row('Meu nome (para o carro me chamar pelo nome)', 'Usado apenas na conversa com a IA, para a alma falar com você pelo nome.', toggle(s.get('ai.shareDriverName'), set('ai.shareDriverName'))),
      row('Perfil do veículo (marca, modelo, motor)', null, toggle(s.get('ai.shareVehicleProfile'), set('ai.shareVehicleProfile'))),
      row('Dados ao vivo (velocidade, temperatura…)', null, toggle(s.get('ai.shareLiveData'), set('ai.shareLiveData'))),
      row('Códigos de falha (DTC)', null, toggle(s.get('ai.shareDiagnostics'), set('ai.shareDiagnostics'))),
      row('Resumo da manutenção', null, toggle(s.get('ai.shareMaintenance'), set('ai.shareMaintenance'))),
      button({ label: 'Ver exatamente o que é enviado', icon: 'info', size: 'sm', kind: 'ghost', onClick: preview }));
  }

  function obdCard() {
    const s = settings;
    const avail = ctx.obd.availability(window);
    return card('OBD2', { iconName: 'obd' },
      h('ul', { class: 'avail-list' }, avail.map((a) => h('li', {}, ic(a.icon, 18), h('div', {}, h('strong', {}, a.label), h('small', {}, a.supported ? a.description : a.reason)), badge(a.supported ? 'Suportado aqui' : 'Indisponível', a.supported ? 'ok' : 'neutral')))),
      row('Adaptador preferido', null, select(avail.map((a) => [a.kind, a.label]), s.get('obd.preferred'), { on: { change: (e) => s.set('obd.preferred', e.target.value) } })),
      row('Reconectar automaticamente', 'Tenta de novo com intervalos crescentes se a conexão cair.', toggle(s.get('obd.autoReconnect'), set('obd.autoReconnect'))),
      button({ label: 'Abrir conexão OBD2', icon: 'link', size: 'sm', onClick: () => ctx.openObdDialog() }),
      h('p', { class: 'muted' }, 'A Alma do Carro opera em modo somente leitura: não programa a ECU nem envia comandos não documentados.'));
  }

  function dataCard() {
    const file = h('input', { type: 'file', accept: 'application/json,.json', hidden: true, on: { change: onImport } });
    const usage = h('small', { class: 'muted' }, 'Calculando uso…');
    ctx.db.usage().then((u) => { usage.textContent = u.usage != null ? `Uso de armazenamento: ${fmtNum(u.usage / 1024, 0)} KB${u.quota ? ` de ${fmtNum(u.quota / 1048576, 0)} MB disponíveis` : ''}.` : 'Uso de armazenamento indisponível.'; });
    async function onImport(e) {
      const f = e.target.files?.[0];
      e.target.value = '';
      if (!f || !guardMotion(ctx)) return;
      let payload;
      try { payload = JSON.parse(await f.text()); } catch { return toast('Arquivo inválido.', 'error'); }
      const v = Database.validateBackup(payload);
      if (!v.ok) return toast(v.error, 'error');
      const replace = await confirmDialog({ title: 'Como restaurar?', message: 'MESCLAR mantém seus dados atuais e adiciona/atualiza os do backup (recomendado). SUBSTITUIR apaga os dados atuais antes de restaurar.', confirmLabel: 'Substituir tudo', cancelLabel: 'Mesclar', danger: true, icon: 'database' });
      try {
        if (replace && !(await confirmDialog({ title: 'Substituir todos os dados?', message: 'Os dados locais atuais serão apagados e trocados pelo backup.', confirmLabel: 'Substituir', danger: true, requireText: 'SUBSTITUIR' }))) return;
        const r = await ctx.db.importAll(payload, { mode: replace ? 'replace' : 'merge' });
        await ctx.reloadAll();
        toast(`Backup restaurado (${r.imported} registros).`, 'ok');
      } catch (err) { toast(err.message, 'error'); }
    }
    return card('Dados e backup', { iconName: 'database' },
      ctx.volatile ? h('div', { class: 'banner banner-warn' }, ic('alert', 18), h('span', {}, 'Armazenamento persistente indisponível: os dados desta sessão serão perdidos ao fechar.')) : null,
      h('p', { class: 'muted' }, 'Tudo fica neste dispositivo. O backup não inclui o token da ponte Wi-Fi.'),
      h('div', { class: 'row-actions' },
        button({ label: 'Exportar backup', icon: 'download', onClick: async () => { const b = await ctx.db.exportAll(); b.stores.settings = (b.stores.settings || []).map((r) => (r.key === 'app' ? { ...r, value: { ...r.value, obd: { ...(r.value?.obd || {}), bridgeToken: '' } } } : r)); downloadText(`bolt-backup-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(b)); toast('Backup exportado.', 'ok'); } }),
        button({ label: 'Restaurar backup', icon: 'upload', onClick: () => file.click() }), file),
      usage,
      h('div', { class: 'row-actions' },
        button({ label: 'Restaurar configurações padrão', kind: 'ghost', size: 'sm', onClick: async () => { await settings.reset(); render(); toast('Configurações restauradas.', 'ok'); } }),
        button({ label: 'Apagar todos os dados locais', icon: 'trash', kind: 'danger', size: 'sm', onClick: async () => { if (!guardMotion(ctx)) return; if (await confirmDialog({ title: 'Apagar tudo?', message: 'Veículos, viagens, serviços, falhas, alertas e configurações deste dispositivo serão apagados definitivamente. Exporte um backup antes.', confirmLabel: 'Apagar tudo', danger: true, requireText: 'APAGAR' })) { await ctx.wipeAll(); } } })));
  }

  function aboutCard() {
    const p = ctx.platform;
    const yes = (v) => badge(v ? 'Sim' : 'Não', v ? 'ok' : 'neutral');
    return card('Sobre este dispositivo', { iconName: 'info' },
      h('p', {}, `${APP.name} ${APP.version}`),
      h('ul', { class: 'avail-list compact' }, [['Contexto seguro (HTTPS/localhost)', p.secureContext], ['Web Bluetooth (BLE)', p.webBluetooth], ['Reconhecimento de voz', p.speechRecognition], ['Síntese de voz', p.speechSynthesis], ['Geolocalização', p.geolocation], ['Armazenamento local (IndexedDB)', p.indexedDB], ['Funciona offline (Service Worker)', p.serviceWorker], ['Ponte nativa (BoltNative)', p.native.present]].map(([l, v]) => h('li', {}, h('span', {}, l), yes(v)))));
  }

  render();
  applyLock();
  cleanups.push(ctx.onTick(applyLock), voice.on('voices', () => {}));
  return { destroy: () => cleanups.forEach((c) => c && c()) };
}
