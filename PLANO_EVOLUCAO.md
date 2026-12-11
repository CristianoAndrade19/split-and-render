# Evolução para um editor com experiência CapCut e melhor desempenho

Este é o plano proposto após a correção dos cinco problemas da análise. As etapas abaixo são trabalho futuro, salvo quando explicitamente descritas como base já implementada. O objetivo é rapidez para editar, fidelidade do resultado e segurança dos projetos em celulares reais.

## Atualização 1.19: prioridade aos travamentos

Implementados nesta rodada: virtualização horizontal/vertical das cinco faixas e de suas miniaturas/waveforms; qualidade adaptativa de toda a composição da prévia; reutilização de ajustes e uploads do mesmo quadro; decodificação de áudio compartilhada e serializada, com orçamento de memória e preparação por proximidade do playhead; processamento pesado de áudio em worker com fallback cooperativo; miniaturas em fila que pausa durante reprodução/exportação; salvamento serializado por projeto/revisão e erro de inicialização recuperável.

Os testes de carga sintética e as limitações estão em [DESEMPENHO.md](DESEMPENHO.md). Essa entrega não inclui transcodificação persistente de proxies de mídia, composição integral em worker, exportação de áudio em blocos ou os recursos futuros de tracking/legendas. A redução adaptativa da prévia não equivale a criar um vídeo proxy. A próxima decisão sobre proxies deve usar medições de decodificação e composição do mesmo projeto no aparelho de destino.

## Base entregue nesta rodada

1. Corte de rampas preserva a curva em cada trecho, inclusive reverse e slow motion com intervalos muito curtos.
2. Exportação separa preparação/mixagem de áudio da renderização; fallback deve preservar a mixagem e informar o formato real.
3. Prévia usa regras conservadoras para hardware direto e composição compartilhada para transições; Turbo atua sobre a resolução.
4. Controles de edição agrupam histórico por gesto/campo, incluindo os controles que não registravam desfazer.
5. Repositório ganhou documentação, CI, exclusão de dependências/caches do versionamento, carregamento sob demanda e ações reais na navegação inicial.

## 1. Experiência e identidade

Manter a familiaridade do fluxo importar → editar → exportar. Organizar ferramentas pelo objeto selecionado, com busca e favoritos; oferecer layout desktop próprio e alvos de toque confortáveis no celular. Substituir telas decorativas por funções úteis. Toda ação deve ter resultado visível, desfazer e indicação de progresso quando demorar.

Criar biblioteca de modelos reais e editáveis: estrutura de cortes, texto, cor e animação. Evitar transformar o editor em feed antes de concluir a edição. Separar configurações do aplicativo, projeto e clipe. Aplicar linguagem visual consistente para estado selecionado, camada, aviso e erro.

Critério: tarefas de importar, cortar, colocar música e exportar devem ser concluídas sem procurar funções em menus sem ação. Fazer sessões de uso com poucos usuários antes de reorganizar todos os painéis.

## 2. Arquitetura e modelo de edição

Dividir o store por domínio: projetos/mídias, comandos de edição, histórico e UI. Extrair operações puras e comandos com inversão para que o histórico não precise copiar o projeto inteiro em toda operação. Manter transações para gestos e um identificador de revisão para impedir autosaves assíncronos antigos de substituir estados novos.

Introduzir versão explícita do esquema, migrações e validação de backups. Tratar erros de quota e de carregamento como estados recuperáveis. Não abandonar projetos após timeout de inicialização como se o banco estivesse vazio.

Critério: migrar projetos de todas as versões suportadas; recuperar fechamento durante salvamento; desfazer/refazer uma sequência aleatória e voltar ao estado inicial.

## 3. Desempenho do motor

Separar o custo de decodificação, composição e UI. Gerar proxies de edição leves em segundo plano e usar os originais na exportação. Cachear miniaturas, waveform, proxies e pequenos trechos decodificados com orçamento explícito e descarte por uso recente.

Mover tarefas adequadas de decodificação/análise para workers. WebCodecs oferece acesso por quadro e APIs disponíveis em workers; ainda exige detecção dos codecs/configurações suportados. [Referência WebCodecs](https://developer.mozilla.org/en-US/docs/Web/API/WebCodecs_API).

Avaliar composição com OffscreenCanvas em worker, mantendo caminho alternativo onde necessário. A API permite separar o canvas do DOM e executar trabalho fora da thread da interface. [Referência OffscreenCanvas](https://web.dev/articles/offscreen-canvas).

Critério: comparar o mesmo projeto e aparelho antes/depois. Medir p50/p95 do tempo por quadro, quadros perdidos, latência de seek, memória e temperatura. Escolher automaticamente 30/60 fps e resolução de preview com base no orçamento, sem retirar edições da cena.

## 4. Timeline e montagem

Virtualizar clipes, miniaturas, waveforms e subfaixas, mantendo no DOM apenas a janela visível e uma margem. Criar índice temporal para evitar buscar todas as camadas a cada quadro. Isolar atualizações de playhead das atualizações React de conteúdo.

Adicionar trim com semântica consistente em reverse/rampas, ripple/roll/slip, agrupamento e vínculo áudio-vídeo, bloqueio/solo de trilhas, atalhos, duplicação em bloco e seleção por região. Preservar envelopes de keyframes ao aparar/dividir áudio e vídeo.

Critério: projeto sintético de 1.000 clipes mantém quantidade de elementos proporcional à janela, não ao projeto; corte e trim mantêm os mesmos quadros de origem nos trechos preservados.

## 5. Fidelidade visual e renderização

Construir uma representação comum da cena por timestamp, consumida por preview e exportação. Reduzir implementações paralelas em CSS que exigem manutenção separada. Transformações, interpolação, fundos, overlays, efeitos e textos devem ter ordem de composição documentada.

Implementar recuperação de perda do contexto WebGL e reconstrução das texturas. Validar também caudas de overlays depois do fim da faixa principal e projetos sem vídeo principal. A resolução pode mudar entre preview e exportação, mas o enquadramento e a presença das camadas não.

Critério: imagens de referência para cenas compostas, com tolerância de comparação definida para diferenças de resolução/encoder. Incluir transições, cenas escuras, rotação de iPhone e bordas de cortes.

## 6. Cor, máscaras e efeitos

Definir espaço de cor e conversão de entrada/saída; criar tratamento explícito para fontes HDR antes de prometer exportação HDR. Adicionar scopes de histograma, waveform e vectorscope, LUTs e presets salvos pelo usuário.

Dar a cada camada sua própria máscara e composição de ajustes, evitando que a última máscara represente a pilha inteira. Garantir que ajustes de detalhe também funcionem em overlays. Melhorar Match Cor para amostrar o timestamp correto de reverse/rampa e permitir escolher entre referência original e já corrigida.

Critério: cartas de cor conhecidas, cenas de tons de pele, cinzas neutros, máscaras sobrepostas e comparação entre preview/export. Tratar granulação e efeitos temporais com sementes determinísticas.

## 7. Animação, velocidade e tracking

Unificar relógios e interpolação; oferecer editor de curvas de movimento, hold/easing e presets editáveis. Preservar poses nas operações de corte/trim. Adicionar speed ramp com reprodução pré-processada em proxy e comparação por quadro.

Implementar rastreamento de movimento como análise separada, cancelável, que gera keyframes editáveis. Avaliar estabilização e recorte automático depois de medir custo e qualidade em vídeos reais. O modo atual chamado fluxo óptico precisa de validação de artefatos antes de ser tratado como equivalente a ferramentas profissionais.

## 8. Áudio

Adotar um grafo de áudio compartilhado, com semântica única de volume, pan, fades, keyframes e ducking em todos os caminhos. Permitir escolher se mudança de velocidade preserva pitch. Substituir ducking apenas por energia por opção de detecção de fala quando a qualidade justificar o custo.

Processar a mixagem em blocos para não alocar PCM da timeline inteira. Acrescentar medidores de pico/loudness, normalização, limitador e waveform real com múltiplas resoluções. Diferenciar visualmente waveform ainda não analisado, em vez de apresentar dados sintéticos como análise.

Critério: mistura com referências PCM, testes de ganho, ausência de clipping introduzido pelo motor e sincronismo de áudio/vídeo em projetos longos. Manter o arquivo final como referência de validação.

## 9. Texto e legendas

Adicionar edição por palavra/tempo, importação/exportação SRT/VTT, estilos reutilizáveis, fontes locais e áreas seguras por plataforma. Usar a mesma medição e composição de texto em preview e exportação.

Para legendas automáticas, começar com transcrição opcional e cancelável, explicando se é local ou remota. Permitir corrigir o texto e a temporização sem repetir toda a análise. Legendas e tracking devem produzir dados editáveis do projeto.

## 10. Exportação e compatibilidade

Executar uma verificação de capacidades antes de iniciar e apresentar somente combinações viáveis de container/codec. Definir MP4/H.264/AAC como opção de compatibilidade quando disponível, com alternativa claramente identificada. Não anunciar um arquivo como salvo antes da ação de download/compartilhamento.

Adicionar fila de exportações, previsão de espaço/tempo, cancelamento por fase e recuperação somente de arquivos finalizados. Tornar o pipeline offline determinístico para que render lento não altere a duração. MediaRecorder deve continuar identificado como compatibilidade em tempo real, não como substituto perfeito do encoder por quadro.

Critério: inspecionar codecs, duração, timestamps e áudio dos arquivos produzidos; reproduzi-los em Safari, Chrome, players do sistema e aplicativos de destino. Ensaiar MP4/MOV com AVC/HEVC, rotação, VFR, faixas sem áudio e fontes não suportadas pelo parser próprio.

## 11. Mídia, persistência e recuperação

Carregar mídias sob demanda por projeto e por clipe. Armazenar proxies/cópias opcionais em OPFS com cotas, progresso e limpeza controlada. Adicionar um pacote portátil que inclua mídia quando o usuário escolher, mantendo o backup JSON leve.

Consultar espaço disponível e solicitar persistência quando adequado; armazenamento do navegador é sujeito a quotas e políticas de remoção, portanto a cópia externa continua necessária. [Referência de armazenamento](https://developer.mozilla.org/en-US/docs/Web/API/Storage_API/Storage_quotas_and_eviction_criteria).

Critério: reabrir projetos grandes sem carregar todas as mídias em RAM; restaurar após encerramento inesperado; tratar quota esgotada sem perder a última versão íntegra.

## 12. Acessibilidade e controles

Completar teclado, foco visível, nomes acessíveis, contraste e anúncios de progresso. Sliders precisam permitir teclado e valores digitados; gestos complexos devem ter alternativa por botão. Permitir zoom de interface e respeitar preferência de movimento reduzido.

Usar WCAG 2.2 AA como meta verificável, com testes manuais de leitor de tela e teclado, além da análise automática. [Recomendação W3C](https://www.w3.org/TR/WCAG22/).

## 13. PWA e aplicativo nativo

Adicionar cache versionado do aplicativo, atualização controlada e abertura offline. Evitar trocar código no meio de uma edição/exportação. Tratar suspensão, retomada, orientação e áudio do sistema.

Manter o núcleo de edição comum. Se o objetivo exigir arquivos longos, acesso persistente à galeria e exportação em background no celular, avaliar integração nativa via Capacitor para I/O e codecs, sem reescrever toda a interface. Só criar projetos nativos quando houver aparelhos e processo de distribuição para validá-los.

## 14. Qualidade, observabilidade e entrega

Expandir CI com testes de integração de navegador e testes visuais. Ter corpus pequeno de mídia com licença conhecida e resultado esperado. Executar matriz de Safari/iOS, Chrome/Android e desktop; emulação não substitui validação de memória/decoder em aparelho.

Instrumentar contadores locais de frames, seek, decoder, memória e tamanho de cache. `requestVideoFrameCallback` fornece metadados por quadro úteis para medições; FPS configurado não significa FPS entregue. [Referência de medição por quadro](https://developer.mozilla.org/en-US/docs/Web/API/HTMLVideoElement/requestVideoFrameCallback).

Guardar regressões de desempenho como artefatos de CI quando possível. Atualizar dependências em mudanças pequenas e revisáveis, com lockfile e testes. Manter fonte/artefatos publicados separados na futura migração do deploy para Actions.

## Ordem proposta

| Etapa | Entrega | Condição de avanço |
| --- | --- | --- |
| 1 | Validar correções atuais em aparelhos; corpus audiovisual; salvamento por revisão | Sem perda de edição/áudio nos cenários essenciais |
| 2 | Proxies, timeline virtualizada, índice temporal e orçamento de caches | Medições melhores nos mesmos aparelhos e projetos |
| 3 | Grafo comum de cena/áudio, composição fiel e exportação em blocos | Preview/export coerentes e memória controlada em projetos longos |
| 4 | Ferramentas de montagem, cor, texto, presets e acessibilidade | Fluxos completos sem ações decorativas ou atalhos escondidos |
| 5 | Tracking, legendas automáticas, PWA completa e integração nativa opcional | Custo, qualidade, privacidade e distribuição validados |

Eu priorizaria previsibilidade e medição antes de adicionar novos efeitos: uma ferramenta de edição melhor precisa manter o trabalho do usuário e reproduzir o que ele montou, inclusive no arquivo exportado.
