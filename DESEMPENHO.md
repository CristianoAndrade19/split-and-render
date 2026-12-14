# Desempenho da edição — 1.20.4

As melhorias tratam trabalho repetido no playback, concorrência de processamento, elementos fora da tela e continuidade entre clipes. Os números abaixo são verificações de lógica/estrutura; não são uma medição de FPS em celular.

Validação da 1.20.4: 320 testes em 17 arquivos, TypeScript e build de produção em `npm run check`. São 18 testes adicionais em relação à 1.20.3. Os cenários de playback exercitam o controlador e o renderer com eventos, relógios de mídia e chamadas WebGL simulados. Isso não substitui medir decodificação e apresentação no Safari físico.

O benchmark de CPU abaixo foi executado na rodada 1.19. A validação dos cortes usa o controlador real com eventos de mídia simulados; não exercita o decoder nem as políticas de áudio de um iPhone físico.

## 60 fps originais sem interpolação — 1.20.4

Para fonte de 60 fps constantes em velocidade 1×, a combinação é exportação a 60 fps e fluidez Padrão. O projeto já nasce com 60 fps; escolher explicitamente outra taxa continua sendo respeitado. A interface explica que Mesclar/Fluxo óptico não são necessários nesse caso. Fonte 59,94 fps, taxa variável ou câmera lenta não tem correspondência universal de um quadro original por quadro de saída a 60 fps.

- O decoder consulta a tabela de timestamps do original para confirmar que recebeu o quadro necessário. Foi reproduzida na versão anterior a repetição do penúltimo quadro quando o decoder omitia o último. A nova versão rejeita a ausência, em vez de reutilizar silenciosamente outro quadro.
- A decodificação pode entregar assim que chegam os quadros necessários, sem a antiga antecipação fixa de 85 ms. A seleção respeita a ordem de apresentação de B-frames. O contrato do decoder está na [especificação WebCodecs](https://www.w3.org/TR/webcodecs/).
- Os timestamps e durações de saída usam diferenças entre limites de quadros em microssegundos; 60 quadros totalizam exatamente um segundo. Contagem, sequência de timestamps e integridade da faixa de vídeo no MP4 final são verificadas. Esperas do encoder têm limite e aceitam cancelamento.
- Exportação a 60 fps exige o caminho quadro a quadro: a aplicação informa erro quando só há gravação em tempo real ou busca aproximada em HTMLVideo. Isso inclui falha do encoder AAC que exigiria MediaRecorder. Não há redução automática de FPS nem remoção do áudio. Em navegadores sem esses codecs, exportar a 60 fps pode ficar indisponível; esse limite é explícito.
- Vídeo reverso também usa o decoder de pacotes, com `trimEnd` exclusivo. Em fontes com GOP longo, isso pode exigir repetição de decodificação ao retroceder.

O teste integrado percorre demuxer, stepper, exportador, muxer e validação final reais. Substitui codecs nativos e renderer por callbacks que retornam o pacote do quadro selecionado. Os sete MP4s de teste cobrem sequência normal, cortes no mesmo arquivo e entre arquivos, reverso, entrega assíncrona, encoder lento e quadros retidos até flush. Verificação independente com ffprobe/ffmpeg: todos têm 60/1, 60 quadros, duração de 1,000000 s e 60 hashes de imagens distintos, na sequência do original (invertida no teste reverso). Há teste adicional da tabela de amostras de um MP4 real com B-frames, omissões, timestamps duplicados e codecs indisponíveis. Música com AAC também é testada em Padrão.

Isso verifica identidade e cadência no pipeline controlado, não os codecs nativos do Safari. Não garante pixels idênticos numa exportação normal, que recodifica o vídeo, nem elimina limitações de hardware. Falta validação no iPhone físico. Fixtures e reprodução: `src/engine/__tests__/fixtures/README.md`.

## Música ausente no MP4 — 1.20.3

Relato: música adicionada, exportação nas configurações máximas, tanto Mesclar quanto Fluxo óptico, com MP4 sem som. O usuário lembra uma indicação de AAC nos detalhes. Os dois modos visuais passam pela mesma preparação de áudio. Sem o arquivo exportado do aparelho, não foi possível atribuir o relato a uma única causa.

Foram reproduzidas quatro falhas antes das correções: descrição AAC vazia aceita como válida; música sem mídia reconectada descartada; trecho musical sem amostras decodificadas omitido; e gravação de compatibilidade concluída com `AudioContext.state === 'running'`, mas relógio parado.

- A saída AAC recebe uma configuração válida de frequência/canais mesmo quando a descrição do encoder está vazia. Pacotes ADTS têm o cabeçalho removido antes de entrar no MP4; configuração incompatível, pacote vazio/truncado ou codificação incompleta aciona o caminho de compatibilidade com a mesma mixagem já pronta. A distinção entre AAC bruto, ADTS e `AudioSpecificConfig` segue o [registro AAC do WebCodecs](https://www.w3.org/TR/webcodecs-aac-codec-registration/).
- Após fechar o MP4, a exportação lê o arquivo e confere existência da faixa, quantidade de pacotes, frequência, canais, duração e limites dos dados. Uma falha impede oferecer o resultado como concluído e libera o arquivo temporário. Isso verifica estrutura e cobertura; não decodifica toda a trilha em produção.
- Música adicionada com arquivo ausente ou trecho incompleto gera erro específico, em vez de sumir silenciosamente da exportação. Projetos intencionalmente mudos continuam permitidos.
- No gravador de compatibilidade, o relógio de áudio precisa avançar antes de iniciar. Uma recuperação de suspend/resume é permitida nessa preparação. Durante a gravação, um monitor independente do render detecta parada do áudio, e o encerramento acompanha o tempo efetivamente processado, inclusive quando um quadro visual demora.

O teste integrado executa `exportProjectVideo` com música adicionada, vídeo principal mudo, 1080p/60, bitrate customizado de 60 Mbps e cada modo de interpolação. Usa pacotes reais de um fixture sintético de 0,5 s, substituindo as chamadas dos codecs nativos e do renderer. A preparação de áudio, normalização AAC, muxer MP4 e escrita do Blob são reais. Portanto, o teste verifica a passagem das configurações e a integridade do arquivo; não mede a qualidade visual do fluxo óptico nem a codificação de 60 Mbps no iPhone.

Os quatro arquivos gerados (Mesclar/Fluxo óptico × descrição vazia/ADTS) foram inspecionados por `ffprobe` e decodificados por `ffmpeg`: 1920×1080 a 60 fps, AAC estéreo a 48 kHz, sem erro de decodificação. RMS por canal: aproximadamente 0,1372/0,1369; frequências dominantes: 439,2/880,8 Hz, correspondendo aos tons sintéticos de 440/880 Hz. Não eram trilhas silenciosas. O fixture e as instruções para reproduzir a verificação estão em `src/engine/__tests__/fixtures/README.md`.

Ainda falta testar o arquivo do relato e a nova versão no Safari físico. Não houve audição do MP4 do usuário nem teste nativo dos codecs Apple nesta rodada.

## Gravação das pausas nos cortes — 1.20.2

Foi inspecionada a gravação `WhatsApp Video 2026-12-14 at 01.07.28.mp4`, de 18,010 s, 384 × 848. O usuário confirmou que o projeto mistura recortes do mesmo original e arquivos diferentes. A gravação tem timestamps variáveis: seus quadros não permitem atribuir um FPS exato ao editor.

- Na primeira transição, o contador mantém os mesmos pixels de aproximadamente 5,280 a 5,647 s e de 5,878 a 6,378 s da gravação. A prévia ainda muda em parte desse intervalo; isso não comprova um congelamento integral do vídeo.
- Na troca seguinte, há outro intervalo de aproximadamente 12,668 a 12,968 s sem atualização visível do contador.
- A primeira troca passa de vídeo direto para GPU e volta ao vídeo direto. O efeito colorido pertence à transição; não foi tratado como corrupção de imagem. O áudio do arquivo não pôde ser ouvido nesta sessão.

As regressões abaixo foram reproduzidas no código. Elas explicam trabalho que pode provocar espera nos cortes, mas não isolam todas as causas da gravação no aparelho.

| Falha ou trabalho repetido | Correção e evidência |
| --- | --- |
| rAF atrasado 80 ms jogava fora a entrada já decodificada | Mantém o próximo quadro preparado e compensa a pequena diferença de relógio sem novo seek. Testes falharam antes da correção em saltos no mesmo arquivo e em arquivos diferentes; agora também cobrem velocidades de 0,25× a 4×. Busca explícita, recorte alterado e salto maior continuam reposicionando |
| Após o corte, o render da transição rebuscava o vídeo de saída enquanto o próximo começava | Conserva na GPU o último quadro de saída apresentado durante a primeira metade. Se não existe cache válido, ou após seek/pausa, usa o tempo exato do parceiro. Não grava no cache uma transição com decoder ainda em seek |
| Parceiro parado era reenviado e corrigido em cor a cada quadro | Dois buffers de prévia guardam as fontes já corrigidas. Em 60 quadros simulados de transição, os uploads de vídeo passam de 120 para 61 e as chamadas de desenho de 300 para 241. Composição, efeitos animados, máscaras e transformações continuam atualizados. Os buffers são limitados à resolução da prévia e liberados ao descartar o renderer |
| Alterar apenas música ou salvar o projeto recriava os ajustes visuais | Cache depende dos ajustes visuais, mantendo referências entre mudanças de volume/fade e snapshots. O teste integrado de controlador, renderer e música mantém uma única voz/stream através do corte atrasado, inclusive ao mudar volume/fade |
| Checagem de upload do WebKit repetia leituras síncronas em cenas escuras | Faz a checagem no preview nativo pausado quando possível; um resultado inconclusivo aguarda 500 ms antes de tentar novamente na prévia. O teste passa de 30 leituras em 30 quadros para uma, preservando a detecção posterior de upload incompatível e o fallback |

A reutilização do quadro de saída só vale para reprodução ao vivo: ela segura o último quadro realmente renderizado antes do corte, que pode preceder o ponto exato de saída por um intervalo de apresentação. Scrub pausado e exportação conservam os tempos exatos. A qualidade adaptativa não força reenviar esse quadro durante a transição. Mudanças de fonte, cor, máscara, rotação ou bypass invalidam o conteúdo correspondente.

Os testes do renderer verificam comandos, estado e liberação de recursos WebGL; não executam shaders em uma GPU real. A exportação mantém seu caminho de resolução e renderização sem esse cache de prévia. Ainda é necessário validar a mesma sequência, com música e Play repetido, no iPhone do relato. Esta rodada não fornece uma nova gravação do aparelho nem comprova sincronia audível.

## Música simples e segundo Play — 1.20.1

O novo relato mostrou que a 1.20.0 não resolveu o problema no aparelho: bastava adicionar música para o primeiro Play travar, e o segundo podia terminar em “A mídia não respondeu”. A revisão encontrou falhas na coordenação dos relógios, além do custo das análises. Oito cenários adicionais falharam antes das respectivas correções; a rodada acrescenta onze regressões ao controlador.

| Falha reproduzida | Tratamento |
| --- | --- |
| Vídeo parado impedia executar a recuperação do AudioContext | Recupera o áudio antes de esperar o vídeo; continua verificando o dispositivo mesmo com vozes temporariamente suspensas |
| Suspend/resume pendente sobrevivia ao Pause e bloqueava o próximo Play | Cada tentativa invalida callbacks anteriores; pedidos pendentes têm limite e relógio avançando permite prosseguir mesmo com promessa de resume atrasada |
| Relógio do vídeo atualizado em passos de 200 ms gerava cinco inícios de música em 800 ms | Corrige drift apenas quando os dois relógios avançam; nesse teste, uma única voz permanece ativa sem stop |
| Inicialização de áudio lenta disparava suspend/resume após 120 ms | Dá margem de 500 ms ao relógio nativo, sem recriar fontes enquanto não há evidência de avanço para comparar |
| Uma música ativa recebia Play, Pause e Play no mesmo toque | Inicia uma única vez no gesto; durante espera pelo vídeo, silencia o ganho do streaming e reposiciona uma vez ao retomar, preservando o elemento e restaurando o ganho após o seek |
| Vídeo reverso em seek interrompia a música | Só usa o vídeo para bloquear a música quando ele realmente controla o relógio da timeline |
| Recuperação do vídeo chamava Play ou recarregava o decoder durante a recuperação do áudio | Evita as duas recuperações concorrentes; após falha de áudio confirmada, o próximo Play cria um contexto e conexões novos |
| Mensagem genérica ocultava qual motor parou | Distingue áudio de vídeo e oferece “Copiar diagnóstico”, com os relógios/estados capturados antes da limpeza, sem nomes de arquivos, URLs ou conteúdo do projeto |

O cenário de dois relógios parados é compatível com [relatos do WebKit envolvendo áudio e vídeo](https://bugs.webkit.org/show_bug.cgi?id=263627), mas os testes não demonstram que esse seja o defeito específico do aparelho do usuário. O caso de 200 ms é uma condição de estresse simulada, não uma medição da frequência de atualização do Safari. Não houve teste em iPhone físico nesta rodada.

## Reprodução com música e recuperação — 1.20.0

O relato confirmado na 1.19.1 era: Safari no iPhone, botão muda para Pause, mas vídeo e tempo não avançam. Foram reproduzidos seis casos de falha antes das correções, incluindo o relógio preso no fim do vídeo e cinco reinícios de uma música em 800 ms de espera pelo próximo clipe. Esses valores vêm de relógios simulados, não de uma captura do aparelho do usuário.

| Caminho | Correção e verificação |
| --- | --- |
| Música ultrapassa o fim da faixa de vídeo | O relógio sai do último vídeo e continua até o fim das demais camadas; Play no ponto exato do fim do vídeo também avança |
| Vídeo esperando decoder/seek | Vozes de buffer são suspensas; streaming é silenciado e reposicionado ao retomar, evitando reinícios contínuos |
| Safari com AudioContext interrompido | Recupera estados não ativos nas rotas de buffer e streaming; não agenda novas vozes enquanto o contexto não roda |
| AudioContext diz `running`, mas seu relógio está parado | Detecta ausência de avanço, tenta suspend/resume e impede reinícios contínuos de fontes; espera limitada |
| Promessa de Play rejeitada ou exceção em áudio/render | Limpa o transporte e apresenta uma mensagem; o botão permite tentar novamente, sem estado de reprodução preso e sem rAF |
| Pre-roll recusado pelo navegador | Aplica uma espera entre novas tentativas, evitando chamar Play a cada quadro; a ativação no corte cancela essa espera |
| Vídeo sem progresso | Mostra carregamento, tenta uma recarga após 2 s e interrompe a tentativa após 6 s; uma recuperação de áudio pendente assume a espera e evita recargas concorrentes |
| Música em streaming futura | Conserva elementos próximos e conexões autorizadas no toque; não destrói o próximo elemento imediatamente após desbloqueá-lo |
| Pause/Play com música em streaming | Restaura o ganho após o desbloqueio silencioso e ignora promessas antigas; busca inicial separada das correções de drift |
| Preparação de música | Não inicia decode integral no Play. Reusa PCM já pronto com teto agregado de 16 MiB na prévia; demais fontes usam streaming com GainNode, preservando volume, fades, automação e ducking |
| Volume/fades/ducking | Atualiza os ganhos sem redesenhar/rebuscar o vídeo parado. Edições só de ganho preservam geometria, duração e referências; 50 mudanças de volume em um projeto de 1.000 clipes fizeram zero leituras dos clipes primários no controlador |
| Recorte de música reduz a duração total | Corrige playhead, timecode e quadro pausado quando a posição anterior fica além do novo fim |
| Análise e interface | Análise de fala cede prioridade à reprodução; o painel informa quando é necessário pausar para concluí-la. Detectar batidas pausa a prévia. Cópias de PCM para worker cedem a thread entre blocos; aba Geral do áudio deixa de renderizar pelo relógio do playback |

O tratamento de `interrupted` segue a [documentação de estados do AudioContext](https://developer.mozilla.org/en-US/docs/Web/API/BaseAudioContext/state). A detecção do relógio congelado também cobre o comportamento descrito em [relatos de interrupção do WebKit](https://bugs.webkit.org/show_bug.cgi?id=263627), sem pressupor que todo travamento seja esse defeito do navegador.

As análises, cache global de PCM, decoders nativos, texturas e áudio de velocidade variável têm orçamentos próprios. O teto de 16 MiB não é o consumo total do editor. Decodes nativos que já começaram não podem ser preemptados pelo JavaScript. Não foram medidos FPS, temperatura, sincronia audível ou estabilidade em Safari físico nesta rodada.

## Continuidade entre clipes — 1.19.1

| Problema identificado no código | Correção |
| --- | --- |
| Próximo vídeo preparado antes do ponto de entrada; início atrasado podia manter a timeline esperando até alcançar o corte | Preparação no ponto de entrada e pre-roll limitado a 40 ms de timeline/25 ms de fonte, após disponibilizar o quadro inicial |
| Espera de até 300 ms e exigência de `readyState >= 3` antes de preparar o próximo clipe | Preparação assim que o atual possui um quadro, com retomada por eventos de metadata e seek; clipes curtos ganham tempo para carregar |
| Metadata do próximo vídeo chegando depois da troca perdia a busca do ponto de entrada | Pedido de seek permanece pendente até poder ser aplicado |
| Ajuste do relógio podia consumir todo o avanço de um quadro, principalmente em câmera lenta | Correção limitada a uma fração do avanço efetivo da mídia; nenhuma correção enquanto o decoder está parado |
| Cortes contínuos descartavam o tempo que passou entre a borda e o rAF seguinte | Mesmo elemento continua tocando, preservando esse tempo; lacunas removidas da fonte continuam sendo cortes reais |
| Edição visual ou snapshot podia interromper a preparação já concluída | Estado reaproveitado enquanto fonte, recorte, direção e velocidade permanecem iguais |
| Transição entre cortes do mesmo arquivo podia usar um único slot ou perder o quadro de saída | Parceiro preparado em outro slot e preservado até terminar a transição |
| Play pendente do pre-roll podia atrasar a retomada ao ativar o áudio no corte | Pedido anterior invalidado na troca; retomada imediata se o elemento pausar, sem esperar a janela de 350 ms |
| Promessas de play/seek antigas podiam atuar depois de pausar ou trocar a fonte | Cancelamento por geração/pedido; recusa de autoplay do standby não silencia o vídeo ativo |

No caminho de iPhone/iPad, o pre-roll permanece mudo e o vídeo de saída é pausado/silenciado antes de ativar o som do próximo. O teste simula a pausa ao desmutar descrita nas [políticas de mídia do WebKit](https://webkit.org/blog/6784/new-video-policies-for-ios/); o comportamento exato ainda precisa ser conferido na versão de Safari do aparelho. A disponibilidade de um quadro (`readyState = 2`) não garante dados suficientes para reprodução contínua, conforme a [definição de readyState](https://developer.mozilla.org/en-US/docs/Web/API/HTMLMediaElement/readyState).

As regressões cobrem cortes entre arquivos, saltos dentro do mesmo arquivo, divisões contíguas, clipes curtos, metadata tardia, relink, transições, pause/play, seek pendente, relógio em 24/30/60/120 Hz, caminho Apple e continuidade de uma música Web Audio adicionada. Elas verificam agendamento, seeks e reinícios; não medem pausas audíveis, FPS ou latência real do codec.

## Mudanças entregues

| Área | Mudança | Efeito esperado |
| --- | --- | --- |
| Timeline | Índices por faixa, janela horizontal com margem, janela vertical para subfaixas e cartões de reordenação virtualizados | Quantidade de elementos acompanha a área visível; o item arrastado conserva seu elemento e captura do ponteiro |
| Miniaturas e waveform | Renderização apenas das células visíveis, inclusive em clipes longos | Evita montar imagens/barras fora da janela |
| Vídeos de sobreposição | Pool com todas as camadas ativas e até dois vídeos futuros em uma janela de 2 s; descarte do decoder ao sair da janela | Evita abrir todos os PiPs do projeto ao mesmo tempo, preservando camadas simultâneas |
| Prévia | Ajustes compostos reutilizados até mudar a revisão ou a camada ativa; uploads reutilizados quando o quadro decodificado é o mesmo | Menos alocações, recombinações e transferências para a GPU |
| Qualidade adaptativa | Redução gradual da resolução de toda a composição sob carga; recuperação com margem; limite visual de 30 fps sob pressão | Menos pixels processados sem remover efeitos, máscaras ou sobreposições; áudio continua sincronizado a cada tick |
| Áudio | Decode de análise compartilhado por Blob e serial; prévia reusa buffers pequenos já prontos ou faz streaming, preparando fontes próximas ao playhead | O Play não espera uma análise integral da música e evita novas grandes alocações de PCM |
| Áudio pesado | Resampling/WAV e detecção de batidas em worker; alternativa em pequenos blocos com devolução de controle ao navegador | Evita longos loops de PCM na thread da interface |
| Mídia em segundo plano | Uma fila de miniaturas, suspensa entre quadros durante reprodução/exportação | Evita disputa de vários decoders com o vídeo que está sendo editado |
| Salvamento | Fila por projeto/revisão, coalescência de alterações e escrita serial; limpeza de órfãos consulta IDs em vez de carregar todos os arquivos | Menos gravações repetidas e preservação de edições feitas enquanto uma gravação anterior termina |

O modo Auto escolhe a resolução da prévia pela carga observada. O botão Turbo solicita uma prévia menor. Ao pausar, o detalhe da prévia volta; a resolução de exportação continua sendo a escolhida nas configurações do projeto.

## Resultados reproduzíveis nos testes

Os testes da timeline renderizam o JSX real com `renderToStaticMarkup`; eventos de navegador e codecs não são exercitados por SSR.

| Cenário | Estrutura anterior | Estrutura atual |
| --- | --- | --- |
| 1.000 vídeos de 5 s; viewport 390 px; zoom 80 px/s; playhead em 2.500 s; margem de 390 px por lado | 1.000 blocos e 10.000 miniaturas | 4 blocos e 30 miniaturas |
| 10.000 itens, 2.000 em cada uma das cinco faixas; mesmo viewport/zoom; playhead em 5.000 s | Todos os itens das faixas montados | 20 blocos, 4 por faixa |
| Vídeo/áudio de uma hora; viewport 390 px; zoom 300 px/s; playhead em 1.800 s | 60 miniaturas e 48 barras de waveform | 29 miniaturas e 2 barras; bordas reais do clipe preservadas |
| 30 quadros decodificados em 60 chamadas de composição animada, mantendo fonte/tamanho/caminho | Upload repetido em cada composição | 30 uploads no teste do cache |
| 20 tarefas de miniatura, incluindo uma falha | Extrações podiam concorrer por arquivo | Concorrência máxima de uma tarefa; fila continua após erro |
| Três consumidores simultâneos do mesmo áudio | Decode separado por caminho | Uma operação de decode compartilhada |
| Dez fontes simultâneas com cerca de 69 MB de PCM por fonte | Decode integral concorria com o playback | Dez fontes preparadas para streaming, zero novos decodes e zero PCM retido pelo controlador nesse teste |
| 10.001 faixas de áudio, incluindo uma música longa sobreposta | Varredura por quadro | Duas ativas encontradas com menos de 100 nós visitados |
| 100 cortes alternando sete fontes, excedendo a capacidade de seis entradas do cache | Fontes podiam ser decodificadas novamente a cada corte na análise | Sete decodes, um por Blob, agrupando todos os cortes da fonte |
| 1.000 PiPs consecutivos de 0,75 s, espaçados a cada segundo, playhead em 0,2 s | 1.000 elementos de vídeo preparados | Três elementos: um ativo e dois próximos; recursos liberados ao buscar outra janela |

Há regressões de teste para arrastar fora da janela, seeks distantes, zoom, subfaixas sobrepostas, cortes, limites das camadas de ajuste, qualidade adaptativa em telas de 30 Hz, edições durante salvamento, gravação na troca de projeto e inicialização lenta/com falha.

O benchmark opcional `node scripts/benchmark-preview.mjs` mede os helpers reais, com 100 chamadas de aquecimento e sem incluir construção dos índices. Em uma execução local (Windows, Node 26.14, Xeon w5-3423), o p95 da composição de ajustes globais + seis camadas passou de 0,0699 ms para 0,0005 ms com cache (1.500 amostras); a consulta de clipe/transição no fim de uma timeline de 1.000 clipes com rampas passou de 0,8692 ms para 0,0041 ms com índice (200 amostras). São custos de CPU desses helpers com cache aquecido; não medem decodificação, GPU, latência de edição ou FPS final. O benchmark fica fora de `npm run check`, pois tempo de execução varia com máquina e carga.

## Como medir no projeto e aparelho reais

1. Usar os mesmos arquivos, navegador, aparelho e projeto antes/depois. Registrar codec/resolução, duração, quantidade de fontes simultâneas e efeitos.
2. Reproduzir o mesmo trecho por 30 segundos em Auto, incluindo um corte com transição e áudio sobreposto. Repetir com Turbo. Medir separadamente a primeira reprodução e a repetição com caches aquecidos.
3. Testar seek para uma parte distante, zoom e arraste da timeline durante a reprodução. Conferir sincronia, fades, ducking e retorno de detalhe ao pausar.
4. Exportar o trecho com as configurações originais e conferir o resultado audiovisual. Os ajustes de qualidade da prévia não entram no projeto exportado.

Para inspeção pelo console do navegador:

```js
const preview = document.querySelector('canvas[data-preview-performance]');
const rendering = preview ? JSON.parse(preview.dataset.previewPerformance) : null;
const timeline = document.querySelector('[data-rendered-clips]');
({ rendering, timeline: timeline && {
  total: Number(timeline.dataset.totalClips),
  rendered: Number(timeline.dataset.renderedClips),
} });
```

A prévia WebGL publica uma amostra por segundo: nível de qualidade, resolução, uploads/reusos, reusos de fontes de transição (`reusedTransitionSources`), caminho de upload (`videoUploadMode`) e percentis de CPU do render e intervalo do rAF. As amostras de timing usam uma janela fixa de 120 registros. CPU do render não mede diretamente o tempo da GPU; intervalo do rAF não equivale a FPS de vídeo entregue. O caminho de vídeo nativo pode não produzir amostras WebGL novas.

Para investigar o último corte, inclusive no caminho de vídeo nativo:

```js
const canvas = document.querySelector('canvas[data-playback-cut]');
canvas ? JSON.parse(canvas.dataset.playbackCut) : null;
```

`route` distingue continuidade no mesmo elemento (`continuous`), próximo clipe preparado (`prepared`) e troca sem preparação concluída (`cold`). `sourceErrorMs` registra a diferença inicial para o ponto esperado na fonte; `seekAtCut` indica reposicionamento na entrada. `firstReadyMs` mede até existir um quadro disponível sem seek, e `firstAdvanceMs` até o relógio da mídia avançar após a troca. Esses tempos são amostrados pelo controlador, não comprovam apresentação na tela nem ausência de falha de áudio. Apenas o último corte é retido, sem histórico crescente. No Safari do iPhone, medir primeira reprodução e repetição de cortes consecutivos, saltos no mesmo arquivo e trocas de arquivo, com e sem música/efeitos.

O canvas também publica `data-playback-status`, com fase e mensagem do transporte. O host `[data-testid="playback-media-host"]` indica em `data-ext-audio-mode` se o áudio usa buffer, streaming ou está esperando vídeo/contexto. Os controles mostram os estados de preparação, espera e erro ao usuário; logs de estado não são uma medição de latência.

## Limites atuais e próxima etapa

- Não foram medidos FPS, consumo total de RAM, temperatura ou sincronismo em aparelho real nesta rodada.
- O cache compartilhado de análise tem teto de 96 MiB/6 entradas, e a prévia reusa até 16 MiB de buffers externos já prontos. Esses tetos não limitam a memória do aplicativo inteiro. Buffers ativos, processamento em worker, vídeo, texturas e exportação têm custos adicionais. A rota de streaming precisa ser validada com sincronia audível no Safari/iOS e Android reais.
- Proxies persistentes de mídia ainda não foram implementados. Reduzir a superfície WebGL não elimina o custo de decodificar o original 4K/HEVC. Se essa etapa dominar as medições, implementar transcodificação cancelável de proxies, orçamento de armazenamento, reconexão ao original e uso exclusivo dos originais na exportação.
- A mixagem da exportação ainda aloca PCM proporcional à duração da timeline. Processar/exportar em blocos é uma etapa distinta.
- A análise integral de batidas/waveform tem limite de memória. Áudios longos continuam reproduzíveis por streaming, mas a detecção de batidas pede um arquivo menor e o waveform pode usar a representação de fallback já existente.
- O zoom muito afastado pode tornar muitos clipes realmente visíveis. Edições que mudam geometria reconstroem índices; snapping e histórico ainda têm custos proporcionais ao projeto.
- A fila de salvamento impede corridas da instância atual do editor. Ela não adiciona um histórico persistente de versões nem sincronização entre abas. A cópia JSON continua sendo a forma de backup da edição; mídias são preservadas à parte.

Próxima prioridade: medir a decodificação no aparelho de destino, implementar proxies onde tragam ganho e consolidar cena/áudio compartilhados com exportação em blocos. Depois avançar as ferramentas de montagem, cor, legendas e tracking descritas em [PLANO_EVOLUCAO.md](PLANO_EVOLUCAO.md).
