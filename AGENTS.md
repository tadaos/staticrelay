# Guia para agentes de código

Este arquivo é para quem vai alterar o staticRelay: o que o projeto é, como conferir o seu trabalho e quais regras o código já segue. O `README.md` explica o funcionamento para quem usa; leia-o antes de mexer num comportamento.

## O que é

Um motor que liga agentes de CLI (Claude Code, Codex e os que falam ACP, como o OpenCode) entre si por protocolo estruturado. Ele é usado de três formas: como biblioteca (`Engine`), como CLI (`strelay run`) e como servidor WebSocket local (`strelay serve`), ao qual interfaces como o staticCore se ligam.

## Comandos

| Comando | Para quê |
|---|---|
| `npm run typecheck` | Confere os tipos. Rode depois de qualquer mudança. |
| `npm test` | Todos os testes. Não gastam tokens: usam adaptadores falsos e CLIs falsas. |
| `npx vitest run test/engine.test.ts` | Um arquivo de teste só. |
| `npm run build` | Gera `dist/`, que é o que o pacote distribui. Rode se mexeu em `package.json`, `tsconfig.build.json` ou nas entradas do pacote. |
| `npm run strelay -- run examples/duo.json "..."` | A CLI direto da fonte, com agentes reais. |

Uma mudança só está pronta com `typecheck` e `test` passando.

## Mapa do código

| Arquivo | Responsabilidade |
|---|---|
| `src/types.ts` | Todos os tipos compartilhados: adaptador, registros, eventos, decisões, falhas. |
| `src/engine.ts` | O núcleo: caixas de entrada, turnos, pedidos, interrupção, recuperação. |
| `src/store.ts` | SQLite: a tabela de registros, o log de eventos, a versão do esquema e as migrações. |
| `src/git.ts` | Processos do host (Git e o setup de um worktree): argv explícito, sem shell, prazo, limite de saída, morte da árvore, variáveis de repositório herdadas removidas. |
| `src/paths.ts` | Caminhos canônicos e a comparação deles (sem caixa no Windows), e a conferência dos caminhos de uma restauração de checkpoint. |
| `src/bridge.ts` | Servidor MCP local que dá `ask`, `send`, `list_agents`, `delegate`, `task_status`, `task_cancel`, `list_models`, `request_secret`, `submit_output`, `schedule_message`, `list_schedules` e `cancel_schedule` a cada agente. |
| `src/models.ts` | Limpeza do catálogo de modelos (o que vem do CLI não é confiável) e a conferência de `modelKnown` e `effortKnown`. |
| `src/mcp.ts` | Servidores MCP e ferramentas de cada agente: a conferência do que é dado, a leitura de `{ fromEnv }` na abertura da sessão e o corte do estado que o CLI informa. |
| `src/adapters/claude.ts` | Claude Code por `stream-json` no stdin e stdout. |
| `src/adapters/codex.ts` | Codex por `codex app-server` (JSON-RPC). |
| `src/adapters/acp.ts` | Qualquer CLI de Agent Client Protocol v1 (JSON-RPC por stdio), por um perfil do host; o nome do perfil é o `kind`. |
| `src/mcp-stdio.ts` | Ponte stdio para o MCP HTTP do motor, que o adaptador ACP dá a um CLI sem MCP por HTTP. É uma entrada do build (`dist/mcp-stdio.js`). |
| `src/profiles.ts` | O registro de adaptadores por nome que a CLI e o servidor usam: os nativos e um por perfil de `acpAdapters`. |
| `src/adapters/process.ts` | Sobe um processo que fala uma linha de JSON por vez; mata a árvore inteira. |
| `src/server.ts` | Servidor WebSocket sobre um `Engine`: a porta local (dono) e, com `remote`, a dos aparelhos pareados, com a tabela de permissões (`COMMAND_PERMISSIONS`, `METHOD_PERMISSIONS`) e os limites. |
| `src/clients.ts` | Credenciais e códigos de pareamento, permissões e rótulos dos aparelhos. |
| `src/protocol.ts` | Contrato do servidor e `PROTOCOL_VERSION`. Só tipos e essa constante; clientes o importam. |
| `src/version.ts` | `VERSION`, a versão do pacote, que o servidor anuncia no `auth`. |
| `src/cli.ts` | `strelay run`, `strelay serve`, `strelay models` e `strelay clients`. |
| `src/cli-clients.ts` | `strelay clients`, separado para ser testado contra um servidor do próprio teste. |
| `src/cli-models.ts` | `strelay models`, separado para ser testado com adaptadores falsos e um Ctrl+C simulado. |
| `test/fixtures/fake-claude.mjs`, `fake-codex.mjs`, `fake-acp.mjs` | CLIs falsas. A última linha do prompt escolhe o que o turno faz. |
| `test/helpers.ts` | Seletores de eventos para os testes. |

## Convenções

- **Sem build para rodar.** O Node 24 executa os `.ts` direto. Por isso:
  - imports relativos levam a extensão `.ts`;
  - nada de `enum`, `namespace` ou outra construção que gere código (o `tsconfig` tem `erasableSyntaxOnly`);
  - tipos são importados com `import type` ou `type` na lista (`verbatimModuleSyntax`).
- **Idioma.** Código, comentários e nomes de teste em inglês. `README.md`, `TASKS.md`, `AGENTS.md` e os textos que a CLI mostra em português.
- **Comentários** dizem o porquê ou uma restrição que o código não mostra. Não narram o que a linha faz.
- **Dependências.** Hoje são três: `@modelcontextprotocol/sdk`, `zod` e `ws`. Prefira o que o Node já traz (`node:sqlite`, `WebSocket` cliente, `parseArgs`) a uma dependência nova.
- **Documentação junto com o código.** Mudou um comportamento que o `README.md` descreve? Atualize-o na mesma mudança. Descobriu algo de um protocolo ou tomou uma decisão de desenho? Anote em `TASKS.md`.
- **Fim de linha:** LF (`.gitattributes`). O `src/cli.ts` tem shebang e quebraria com CRLF fora do Windows.

## Regras que o código mantém

Estas são as invariantes. Uma mudança que quebre uma delas precisa de um motivo forte e de testes novos.

**Adaptadores**

- `runTurn` nunca rejeita. Falha do agente, inclusive morte do processo no meio do turno, resolve com `isError: true` e, de preferência, com a classe em `failure`.
- O motor nunca chama `runTurn` enquanto outro turno da mesma sessão roda.
- Eventos de um turno já encerrado (interrompido ou abandonado) são descartados, não repassados.
- O adaptador não conhece o motor: tudo o que ele precisa vem em `SessionInput`.
- O adaptador não chama o motor de volta: nem `open` nem os métodos de uma `AgentSession` (`runTurn`, `runCommand`, `steer`, `interrupt`, `close`) chamam o `Engine`. O que o adaptador tem a dizer ao motor vai pelos callbacks de `SessionInput` e pelos eventos do turno. O motor não se defende de um adaptador que faça isso (por exemplo, um `close()` que chama `stop()`).
- `runCommand` segue as regras de `runTurn`. Só mensagens do usuário chegam a ele: um agente não roda comandos em outro.
- O que um subagente do próprio CLI diz e faz sai com `parent` (o id da chamada que o começou) e nunca vira a resposta do turno nem o texto de um aviso. `stopBackground` segue a regra de não rejeitar e só manda ao CLI um id que o CLI listou.
- `onStatus` e `onCommands` podem ser chamados fora de um turno. O motor ignora o que chega depois de `stop()` ou da remoção do agente.
- `capabilities` só declara o que o CLI garante, conferido no código do adaptador. Na dúvida, fica de fora (ausente quer dizer "não"). Uma capacidade nova entra em `AdapterCapabilities` junto com o recurso que ela descreve, nunca antes.
- O motor e os clientes decidem pelas capacidades, nunca pelo nome do adaptador.
- `listModels` é uma sonda passiva: sobe o CLI sem turno, sem gastar tokens, sem servidores MCP do usuário e sem as opções de nenhum agente; tem prazo curto e só resolve depois de o processo sair, em todo caminho. O adaptador não guarda o catálogo: ele é do motor, um registro por tipo de adaptador.

**Núcleo**

- Toda mudança de estado passa por `commit`, que grava os registros e os eventos numa transação e só depois avisa os ouvintes.
- Um evento leva o registro inteiro. Não crie eventos do tipo "aconteceu X" sem registro.
- Os ouvintes recebem os eventos em ordem de `seq`, mesmo quando um ouvinte causa outra mudança durante a entrega.
- **Os ouvintes nunca rodam dentro de uma operação do motor.** `commit` grava na hora, mas a entrega aos ouvintes (`on` e `onDelta`) é adiada para quando a pilha síncrona em curso termina (`queueMicrotask`, um dreno por vez). Assim o que um ouvinte chamar (`stop`, `interrupt`, `removeAgent`, `submit`…) encontra o motor inteiro, e nunca roda dentro de um callback de adaptador. `stop()` entrega o que estiver na fila antes de resolver, e nada depois; um ouvinte removido não recebe o que ainda esperava. Não acrescente defesa contra reentrância síncrona de ouvinte: ela não acontece.
- Depois de cada `await` numa operação do motor (abrir a sessão, esperar um `steer`, esperar o turno), a continuação confere de novo se o motor parou, se o agente ainda existe e se o turno ainda é o corrente.
- **Falha de gravação é fatal.** Um `commit` que não grava leva o motor ao encerramento de `stop()` (logo depois da operação em curso): quem espera é rejeitado com `StateFailure`, `engine.failure` fica preenchido, as gravações seguintes são ignoradas e todo método recusa. A recuperação na próxima abertura cuida do arquivo. Não trate falhas de gravação ponto a ponto.
- Todo pedido pendente termina: respondido, ou expirado quando o turno acaba. Um pedido fora de um turno é recusado na hora.
- Depois de um pedido de interrupção, qualquer falha do turno conta como interrompido.
- **Um filho nunca roda com mais do que o pai.** O que um filho roda (modo, interação, opções, servidores MCP, ferramentas) sai sempre de `childSettings`, e a parte MCP de `childMcp` com as regras da raiz (`rulesFor`): na criação, ao reabrir a sessão, em `settle` e ao adicionar de novo. Um caminho novo que crie, restaure ou reabra um filho passa por ali. Um filho de outro CLI não leva opções e só leva o modo nas duas pontas; o que o adaptador dele recusa não cria o filho (falha fechada).
- **As ferramentas do motor negadas a um agente são negadas pelo motor**, em `callerFor` (cada método confere quando age) e em `serverFor` (a ponte não as lista), nunca pelo CLI. Uma ferramenta nova na ponte entra em `ENGINE_TOOLS` e confere `allowed(...)` como as outras.
- **Só o usuário roda comandos do CLI de um agente.** Uma mensagem com `origin` (repassada pelo host em nome de outra coisa) é texto, em todo lugar que olha `isCommand`, e o cabeçalho dela nunca diz `from=user`. O rótulo vai ao agente por `headerOf`, que o neutraliza.
- Uma mudança de `updateAgent` pedida no meio de um turno espera o fim dele (`deferUpdate`, `applyPending` no `finally` do `pump`): nunca fecha a sessão de um turno em andamento.
- `stop()` precisa deixar tudo encerrado: turnos abandonados, processos fechados, arquivo de estado fechado.
- Um arquivo de estado de versão maior que `SCHEMA_VERSION` não é aberto, e o seu conteúdo não muda (o SQLite pode incorporar um WAL pendente ao fechar). A versão é lida sob o bloqueio de escrita, e as migrações rodam nessa mesma transação, junto com o carimbo da versão.

**Servidor**

- As duas portas escutam só em 127.0.0.1 e exigem `auth` como primeiro pedido. A porta remota (opção `remote`, transporte `proxy`) é a exceção de rede: ela sai da máquina só por um túnel ou proxy que cuida do TLS. Não acrescente escuta em outra interface sem TLS.
- Cada porta aceita só a sua credencial: a local, o token do dono; a remota, a credencial de um aparelho ou um código de pareamento. A administração (`client.*`) só existe na local.
- Todo comando e todo método têm uma linha em `COMMAND_PERMISSIONS`/`METHOD_PERMISSIONS` (o tipo obriga). Um comando novo entra como `owner` até alguém decidir outra coisa. O que roda programa na máquina, dá segredo ou administra agentes fica com o dono. A conferência vem antes da lembrança dos `commandId`, e uma recusa não entra nela.
- O token, o código de pareamento e a credencial de um aparelho nunca vão em argumento de linha de comando, evento, registro legível por clientes ou log. O código fica só em memória (HMAC); a credencial, só como SHA-256 no registro interno `paired_client`.
- Mudou `src/protocol.ts` ou um registro em `src/types.ts`? É uma mudança de contrato: atualize o README, suba a versão e avise os clientes (veja "Clientes" abaixo).
- Cliente que manda `protocol` diferente de `PROTOCOL_VERSION` é recusado com `incompatible` e desconectado. Cliente que não manda entra.

**Versões**

- `PROTOCOL_VERSION` (`src/protocol.ts`) sobe só quando uma mudança quebra um cliente que já existe: campo removido, renomeado ou com outro sentido, comando ou evento que deixa de existir. Acrescentar campo opcional, comando, evento ou código de erro não sobe.
- A versão do esquema é `MIGRATIONS.length + 1` (`src/store.ts`). Mudou o que está gravado de um jeito que o código novo não lê do arquivo antigo (forma de um registro, tabela, coluna)? Acrescente uma migração ao fim de `MIGRATIONS`, com teste em `test/state.test.ts`. Se ela muda a forma de um registro, devolva `{ recordsReshaped: true }`, que apaga o log de eventos. Um campo opcional novo num registro não precisa de migração. Nunca altere uma migração que já saiu numa versão.

## Como testar

- **Padrão:** um teste para cada comportamento novo, em `test/`, sem agentes reais.
  - Lógica do núcleo: adaptador escrito no próprio teste (veja `scripted` e `live` em `test/engine.test.ts`).
  - Tradução de protocolo de um CLI: acrescente uma ação à CLI falsa correspondente e teste em `test/sessions.test.ts` ou `test/codex.test.ts`.
  - Servidor: `test/server.test.ts` tem um cliente WebSocket mínimo.
  - Estado e recuperação: `test/state.test.ts`; a queda é simulada matando um processo filho (`test/fixtures/crash-run.ts`).
- **Agentes reais:** só para conferir o que as CLIs falsas não provam, com tarefas pequenas e `haiku` no Claude. Diga no relato o que foi conferido de verdade e o que não foi.
- **Processos:** um teste ou script que sobe agentes tem de chamar `engine.stop()`. Confira que não sobrou processo (`claude.exe`, `codex.exe`, `node.exe`) e encerre só os que você mesmo abriu.

## Antes de mexer num protocolo de CLI

Não confie na memória: os protocolos mudam de versão para versão.

- **Codex:** `codex app-server generate-ts --out <pasta>` gera os tipos do protocolo da versão instalada (`--experimental` inclui o que é experimental). `STRELAY_DEBUG=1` imprime as mensagens cruas trocadas com o Codex.
- **ACP (OpenCode e outros):** uma sonda pequena que sobe o comando do perfil (`opencode acp`) e fala JSON-RPC por stdio: `initialize`, `session/new`, `session/resume`/`session/load`, `session/set_config_option` não gastam tokens; um `session/prompt` gasta, então só com um modelo gratuito ou barato e "responda só OK". O `cwd` vai como caminho do Windows (`cygpath -m`), não como `/tmp` do Git Bash.
- **Claude Code:** escreva uma sonda pequena que sobe `claude -p --input-format stream-json --output-format stream-json --verbose` e imprime as linhas. Foi assim que os formatos de mensagem, interrupção e permissão foram levantados.
- Anote em `TASKS.md` o que descobriu e em que versão do CLI.

## Armadilhas conhecidas

- **Windows e `detached`:** os processos dos agentes sobem com `detached` para não receber o Ctrl+C do console. Um processo iniciado pelo shell não pode: o `codex app-server` assim nunca responde. Por isso o adaptador do Codex resolve o atalho `.cmd` para `node <script>` e evita o shell.
- **Matar processos no Windows:** `child.kill()` deixa os filhos para trás. Use `taskkill /T /F`, como `process.ts` faz.
- **CLI que sai sozinho deixando filhos (Windows):** o motor só mata a árvore enquanto a raiz vive. Depois que ela saiu, o PID pode ser de outro processo e a árvore não é mais alcançável por ele, então `kill()` não tenta nada. É um limite conhecido, das sessões e das sondas; não há mecanismo para isso.
- **Matar processos fora do Windows:** `kill()` de `process.ts` manda `SIGTERM` ao grupo e não escala para `SIGKILL`. Um CLI que ignore o sinal fica vivo depois da graça da interrupção, do prazo do adaptador ACP depois de uma mudança de modo e do `stop()`. Vale para os três adaptadores; o projeto só é testado no Windows, onde `taskkill /T /F` força. É um limite conhecido, não corrigido.
- **Custo no Claude:** `total_cost_usd` é acumulado por processo; o adaptador devolve a diferença por turno.
- **Limite de quota guardado:** o último `rate_limit_event` rejeitado só explica uma falha que não tem status próprio. Não classifique um 401 como limite de uso por causa de um evento antigo.
- **`cancel` no Claude:** a própria CLI encerra o turno ao receber a recusa com `interrupt`. O motor só chama `interrupt` depois de entregar a recusa (`setImmediate`), para não interromper duas vezes. Esse `Immediate` fica num registro, como os temporizadores, e `stop()` o cancela.
- **Mensagem no meio do turno, no Claude:** o `interrupt` sem `cancel_queued: true` deixa na fila do CLI o que foi escrito durante o turno e não foi lido, e o CLI roda isso depois de parar. E uma mensagem que perde a corrida com o fim do turno vira um segundo `result`; o adaptador trata os dois como um turno só (veja a tarefa 12 no `TASKS.md`).
- **Lista de comandos do Claude:** a resposta ao `initialize` descreve os comandos, mas só a linha `init` do primeiro turno diz quais exigem terminal. O adaptador guarda isso entre processos para a lista não mudar a cada reabertura. Antes da resposta ao `initialize`, qualquer `/nome` do usuário vai cru ao CLI.
- **`result` atrasado no Claude:** todo `result` nomeia as mensagens que responde (`user_message_uuids`, `user_message_uuid`; o do `/clear` também). O adaptador ignora um que nomeia mensagens e nenhuma é do turno corrente; um sem nomes conta como do turno.
- **Custo depois de `/clear`:** o Claude zera o `total_cost_usd` ao começar a conversa nova; o adaptador trata um total menor que o anterior como recomeço.
- **Descrições de comandos:** são cortadas em 200 caracteres. A lista inteira vai em cada evento `commands`, e o Claude lista perto de cem.
- **Anexos no Codex:** um `localImage` cujo caminho não existe, ou que não é imagem, não dá erro: o turno termina e o modelo diz que não viu imagem. Por isso o motor confere os arquivos dos anexos antes do turno.
- **Serviço do OpenCode:** o OpenCode 2 sobe, no primeiro uso de qualquer comando dele (até `opencode models`), um serviço em segundo plano (`opencode serve --service`), compartilhado com as outras sessões do usuário e fora da árvore do `opencode acp`. O motor não o encerra. Numa verificação com o OpenCode real, confira se foi você que o subiu antes de encerrá-lo.
- **`node:sqlite`** emite um aviso de recurso experimental. A CLI o silencia pelo shebang.
- **Vite e `ws`:** quem empacota o motor com um bundler precisa resolver pacotes como o Node faz (`mainFields: ['module', 'main']`, `conditions: ['node']`), senão o `ws` vem na versão de navegador, que não tem servidor.

## Pacote e versões

- O pacote distribui `dist/` (gerado por `npm run build`, que também roda no `prepare`), com três entradas: a biblioteca (`.`), os tipos do protocolo (`./protocol`) e o comando `strelay`.
- `"private": true` no `package.json` impede uma publicação acidental no registro npm. A instalação é pelo repositório git, por tag: `npm install github:tadaos/staticrelay#v0.2.0`.
- Para lançar uma versão: suba `version` no `package.json` e em `src/version.ts` (um teste confere que são iguais), confira `typecheck`, `test` e `build`, faça o commit e crie a tag `vX.Y.Z`.
- Enquanto a versão for 0.x, uma mudança de contrato sobe o número do meio.

## Clientes

- **staticCore** (`..\staticCore`): o card "Agente" é cliente do servidor. Ele tem este pacote como dependência de desenvolvimento, por tag do git (`staticrelay: github:tadaos/staticrelay#vX.Y.Z` no `package.json`): `src/renderer/engine/protocol.ts` reexporta os tipos de `staticrelay/protocol`, e o build (`scripts/build.mjs`) empacota o motor a partir de `node_modules/staticrelay/dist/cli.js`. O que foi combinado lá está em `progress/v5/contratos/6.7-agente.md`. Uma mudança aqui só chega ao app quando ele sobe a tag e empacota de novo; uma mudança de contrato aparece lá como erro de tipo. Antes de mudar o contrato, leia `src/renderer/engine/client.ts` e `model.ts` de lá para dizer em "Pendências do staticCore" o que quebra.

## O que não fazer

- Não faça commit nem push sem que a pessoa peça.
- Não publique no registro npm.
- Não rode agentes reais com tarefas grandes ou modelos caros para testar.
- Não encerre processos que você não abriu.
- Não transforme `TASKS.md` em lista de pendências sem pedir: ele é o histórico das tarefas feitas e das notas técnicas de cada uma.
