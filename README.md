# Split and Render

Editor de vídeo local, com interface inspirada no CapCut e foco em celulares. React + TypeScript + Zustand, prévia em vídeo nativo/WebGL2, áudio Web Audio e exportação WebCodecs/MediaRecorder. Versão 1.19.0.

## Executar

Use Node.js 22 ou superior e npm. Na raiz do projeto:

```sh
npm ci
npm run dev
```

O Vite usa a porta 5173. Para desenvolvimento no próprio computador, localhost fornece o contexto seguro necessário às APIs de mídia. Ao acessar pelo celular na rede, use HTTPS para testar as APIs que exigem contexto seguro.

```sh
npm run typecheck  # TypeScript
npm test           # Testes de lógica e contratos dos motores
npm run build     # Validação TypeScript e produção em docs/
npm run preview   # Servir o build localmente
npm run check     # Testes + build
```

`npm run deploy` constrói e publica `docs/` via gh-pages. Execute somente quando quiser publicar. O workflow em `.github/workflows/ci.yml` apenas valida, em Windows e Linux; não publica nada.

`capacitor.config.ts` aponta para `docs/`. Ainda não existem projetos nativos Android/iOS; `cap:sync` não cria esses projetos automaticamente.

## Fluxo e responsabilidades

```text
Arquivo local → MediaAsset → Project/Zustand → operações de timeline
                                      ├── PlaybackController → preview
                                      ├── IndexedDB → projeto salvo
                                      └── VideoExporter → arquivo final
```

| Local | Responsabilidade |
| --- | --- |
| `src/types/editor.ts` | Contratos de projeto, mídia, clipes e camadas |
| `src/store/useEditorStore.ts` | Ações de edição, importação, histórico e autosave |
| `src/engine/math/` | Tempo da fonte/timeline, rampas, cortes, curvas e correspondência de cor |
| `src/engine/playback/` | Relógio de reprodução, seleção do caminho de preview e fontes A/B |
| `src/engine/webgl/` | Renderização compartilhada entre preview e exportação |
| `src/engine/audio/` | Extração de áudio, batidas, ducking e varispeed |
| `src/engine/export/audio/` | Mixagem, decisão de compatibilidade, AAC e gravação com MediaRecorder |
| `src/engine/export/exportSettings.ts` | Cálculos leves de proporção, resolução e bitrate |
| `src/engine/export/VideoExporter.ts` | Orquestração de quadros, encoder e muxer |
| `src/storage/projectDb.ts` | Projetos e mídias em IndexedDB |
| `src/components/` | Home, editor, timeline, painéis e modais |
| `src/hooks/` | Gestos de navegação e transações de histórico |

A Home carrega primeiro; o editor é carregado ao abrir um projeto e o motor de exportação ao exportar. Evite importar `VideoExporter` por conveniência em componentes de preview; use o módulo leve `exportSettings`.

## Contratos que precisam ser preservados

- A faixa principal é sequencial e magnética. Overlays, ajustes, áudio e texto têm posições independentes.
- A duração do projeto inclui todas as camadas. Alterar a faixa principal não deve deslocar camadas livres sem uma ação explícita de bloco.
- Rampas usam progresso normalizado na direção de reprodução. Dividir um clipe recorta e renormaliza a curva, preservando tempo, velocidade e quadros, inclusive em reverse.
- Uma operação contínua de edição deve gerar uma entrada no desfazer. Gravação automática durante o gesto não deve gerar dezenas de entradas.
- Hardware direto só deve exibir cenas que consegue representar. Turbo reduz resolução do processamento; não deve remover camadas ou ajustes.
- Transições usam a composição WebGL compartilhada com a exportação.
- Áudio AAC direto só é válido quando representa fielmente o projeto. Se a edição exige mixagem, o caminho de compatibilidade precisa receber a mixagem real, mesmo que produza WebM em vez de MP4.
- O cancelamento deve impedir publicação tardia de resultado e liberar encoder, áudio, streams, URLs e arquivos temporários.

## Armazenamento e backup

Projetos são locais ao navegador/origem. Não há conta, upload de vídeos ou sincronização em nuvem. A fonte visual Inter é requisitada ao Google Fonts, com fallback do sistema.

O backup `.capcut-backup.json` guarda a edição e o catálogo de referências; não contém os vídeos, imagens ou áudios. Preserve os originais para reconectá-los.

Arquivos acima de 120 MiB não são copiados para IndexedDB. O carregamento inicial tem orçamento de mídia de aproximadamente 100 MiB, com exceções para arquivos pequenos. Uma referência ausente pode precisar de reconexão mesmo quando o projeto continua salvo.

OPFS é usado para arquivos temporários de exportação quando disponível. Ele reduz cópias do arquivo final em memória, mas a mixagem offline ainda aloca áudio PCM proporcional à duração do projeto.

O salvamento usa uma fila por projeto, com revisões em memória, debounce de 650 ms e espera máxima de 3 s durante edições contínuas. Gravações são serializadas; uma conclusão antiga não substitui o estado do editor nem o status de outro projeto. Ao ocultar a página, a fila tenta concluir as gravações pendentes; o sistema pode encerrar o navegador antes de uma operação assíncrona terminar. Falhas de inicialização mostram uma ação para tentar novamente, em vez de apresentar uma lista vazia como se não existissem projetos.

## Desempenho da edição

A versão 1.19 virtualiza as cinco faixas da timeline, suas subfaixas e os cartões de reordenação. Miniaturas e barras de waveform também são limitadas à janela visível e sua margem. A reprodução move os elementos diretamente; o React atualiza o conteúdo quando essa janela precisa avançar.

A prévia ajusta a resolução interna à carga, reutiliza ajustes e uploads de quadros inalterados e mantém efeitos, máscaras e sobreposições. Pausar restaura o detalhe da prévia; exportar usa a resolução escolhida. A geração de miniaturas é serializada e cede prioridade à reprodução/exportação.

Os vídeos PiP são preparados por proximidade: todas as camadas ativas e até dois vídeos que começarão nos próximos dois segundos. Sair dessa janela libera o decoder, seu callback de quadro e a URL temporária. A criação/liberação do controlador de mídia ocorre no ciclo de vida do componente, incluindo a remontagem de efeitos do StrictMode.

O áudio compartilha decodificações por Blob, com fila e orçamento de cache, prepara fontes próximas ao playhead e executa resampling/batidas em worker, com alternativa cooperativa. Consulte [DESEMPENHO.md](DESEMPENHO.md) para limites, cenários de teste e medição no aparelho.

O manifesto permite instalação. O service worker atual limpa caches antigos e não oferece cache offline do aplicativo.

## Validação

Na entrega 1.19.0, `npm run check` aprovou 194 testes em 13 arquivos, TypeScript e build de produção. O JavaScript inicial tem 407,32 kB (122,06 kB gzip), com editor (390,86 kB), exportador (46,32 kB) e worker de áudio (4,57 kB) separados. O carregamento sob demanda reduz a carga inicial, não o tamanho total do aplicativo. Não houve medição de FPS nem validação audiovisual em aparelhos nesta rodada. Resultados estruturais e benchmark de CPU reproduzível estão em [DESEMPENHO.md](DESEMPENHO.md).

Os testes estão em `src/engine/__tests__` e nos módulos com testes próprios. Incluem cenários de timeline, parsers MP4/MOV, composição lógica, rampas e contratos de áudio. Os testes de APIs de navegador usam doubles controlados; não substituem testes de codecs reais.

Antes de uma publicação, validar também:

1. Importar os dois exemplos; tocar, buscar, dividir e reordenar.
2. Dividir rampas crescente/decrescente e reversas; comparar os quadros antes e depois do corte.
3. Combinar máscara, correção, overlay, texto e transição; alternar Turbo e comparar com exportação.
4. Exportar música + voz, fades, volume 50%/150%, reverse/rampa e áudio somente de overlay. Ouvir o arquivo final.
5. Usar um ambiente sem AAC `AudioEncoder`; conferir áudio, duração e extensão real do resultado compatível. Se o navegador bloquear o contexto de áudio, o botão “Continuar com áudio” deve liberar a gravação sem refazer a mixagem. Suspender o áudio durante a gravação deve produzir erro recuperável.
6. Arrastar curvas, rodas, volume e controles de fundo; desfazer/refazer cada gesto. Editar texto e trocar de painel durante o gesto.
7. Cancelar exportação durante preparação e gravação. Fechar/reabrir o projeto e reconectar mídia.
8. Medir em iPhone/Safari e Android/Chrome reais, além de desktop. Selos e FPS configurado não são medições de fluidez.

## Organização do repositório

`node_modules/`, `dist/`, caches e `*.tsbuildinfo` não pertencem ao Git. Dependências são reproduzidas por `package-lock.json`. A saída `docs/` permanece versionada para compatibilidade com o modelo existente de GitHub Pages; `public/` é a origem dos assets copiados no build. Não coloque documentação editável dentro de `docs/`, pois o build limpa esse diretório.

O [plano de evolução](PLANO_EVOLUCAO.md) detalha as próximas melhorias e os critérios de validação. Não confunda essas propostas com funcionalidades já implementadas.
