# Desempenho da edição — 1.19

Esta rodada trata trabalho repetido no playback, concorrência de processamento e elementos fora da tela. Os números abaixo são verificações de lógica/estrutura; não são uma medição de FPS em celular.

Validação final: `npm run check` aprovou **194 testes em 13 arquivos**, TypeScript e build de produção, incluindo o bundle do worker. O benchmark de CPU abaixo também foi executado separadamente.

## Mudanças entregues

| Área | Mudança | Efeito esperado |
| --- | --- | --- |
| Timeline | Índices por faixa, janela horizontal com margem, janela vertical para subfaixas e cartões de reordenação virtualizados | Quantidade de elementos acompanha a área visível; o item arrastado conserva seu elemento e captura do ponteiro |
| Miniaturas e waveform | Renderização apenas das células visíveis, inclusive em clipes longos | Evita montar imagens/barras fora da janela |
| Vídeos de sobreposição | Pool com todas as camadas ativas e até dois vídeos futuros em uma janela de 2 s; descarte do decoder ao sair da janela | Evita abrir todos os PiPs do projeto ao mesmo tempo, preservando camadas simultâneas |
| Prévia | Ajustes compostos reutilizados até mudar a revisão ou a camada ativa; uploads reutilizados quando o quadro decodificado é o mesmo | Menos alocações, recombinações e transferências para a GPU |
| Qualidade adaptativa | Redução gradual da resolução de toda a composição sob carga; recuperação com margem; limite visual de 30 fps sob pressão | Menos pixels processados sem remover efeitos, máscaras ou sobreposições; áudio continua sincronizado a cada tick |
| Áudio | Decode compartilhado por Blob, fila serial, cache com orçamento e preparação de fontes próximas ao playhead | Evita decodificações repetidas e rajadas de vários arquivos ao mesmo tempo |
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
| Dez fontes simultâneas com cerca de 69 MiB de PCM por fonte | Preparação sem orçamento agregado | Uma fonte decodificada e nove em streaming, contabilizando jobs pendentes |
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

A prévia WebGL publica uma amostra por segundo: nível de qualidade, resolução, uploads/reusos e percentis de CPU do render e intervalo do rAF. As amostras de timing usam uma janela fixa de 120 registros. CPU do render não mede diretamente o tempo da GPU; intervalo do rAF não equivale a FPS de vídeo entregue. O caminho de vídeo nativo pode não produzir amostras WebGL novas.

## Limites atuais e próxima etapa

- Não foram medidos FPS, consumo total de RAM, temperatura ou sincronismo em aparelho real nesta rodada.
- O cache compartilhado de áudio tem teto de 96 MiB/6 entradas; esse teto não é um limite de memória do aplicativo inteiro. Buffers ativos, processamento em worker, vídeo, texturas e exportação têm custos adicionais. Áudio longo/excedente deve seguir pela rota de streaming, cuja compatibilidade precisa ser validada em Safari/iOS e Android.
- Proxies persistentes de mídia ainda não foram implementados. Reduzir a superfície WebGL não elimina o custo de decodificar o original 4K/HEVC. Se essa etapa dominar as medições, implementar transcodificação cancelável de proxies, orçamento de armazenamento, reconexão ao original e uso exclusivo dos originais na exportação.
- A mixagem da exportação ainda aloca PCM proporcional à duração da timeline. Processar/exportar em blocos é uma etapa distinta.
- A análise integral de batidas/waveform tem limite de memória. Áudios longos continuam reproduzíveis por streaming, mas a detecção de batidas pede um arquivo menor e o waveform pode usar a representação de fallback já existente.
- O zoom muito afastado pode tornar muitos clipes realmente visíveis. Edições que mudam geometria reconstroem índices; snapping e histórico ainda têm custos proporcionais ao projeto.
- A fila de salvamento impede corridas da instância atual do editor. Ela não adiciona um histórico persistente de versões nem sincronização entre abas. A cópia JSON continua sendo a forma de backup da edição; mídias são preservadas à parte.

Próxima prioridade: medir a decodificação no aparelho de destino, implementar proxies onde tragam ganho e consolidar cena/áudio compartilhados com exportação em blocos. Depois avançar as ferramentas de montagem, cor, legendas e tracking descritas em [PLANO_EVOLUCAO.md](PLANO_EVOLUCAO.md).
