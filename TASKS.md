# Tarefas

> **Situação (2026-12-12):** as tarefas 1 a 8 estão feitas. Elas ficam como histórico: o que cada uma pedia, o que foi decidido e o que foi descoberto dos protocolos dos CLIs. Depois delas o motor virou um pacote instalável (`npm run build` gera `dist/`; entradas `.`, `./protocol` e o comando `strelay`), descrito no `README.md` e no `AGENTS.md`.
>
> As tarefas 9 em diante são o roteiro da [paridade com o T3 Code](#paridade-com-o-t3-code), aberto em 2026-12-12 a pedido. Só essa parte do arquivo é lista de pendências.

Cada tarefa abaixo foi escrita para ser iniciada numa sessão nova, sem o histórico das anteriores. Leia antes o `README.md` (como o motor funciona) e os arquivos citados na tarefa.

Ao terminar uma tarefa: marque-a como feita aqui, atualize o `README.md` se o comportamento mudou, e rode `npm run typecheck` e `npm test`.

## Ordem e dependências

| # | Tarefa | Depende de | Estado |
|---|---|---|---|
| 1 | Sessão viva por agente e interrupção de turno | — | **feita** (2026-12-10) |
| 2 | Robustez do adaptador Codex | — (mais simples depois da 1) | **feita** (2026-12-11) |
| 3 | Aprovações completas e perguntas do agente | 1 | **feita** (2026-12-11) |
| 4 | Falhas tipadas | — | **feita** (2026-12-11) |
| 5 | Estado persistente em SQLite | 4 (formato dos eventos) | **feita** (2026-12-11) |
| 6 | Servidor WebSocket | 5 | **feita** (2026-12-11) |
| 7 | Ligação com o staticCore | 6 | **feita**, primeira versão (2026-12-11) |

## Contexto comum

**Objetivo do projeto.** Juntar a confiabilidade de ferramentas como o T3 Code (agentes dirigidos por protocolo estruturado, não por terminal) com a customização do staticCore (canvas e componentes, em `..\staticCore`). Este repositório é o núcleo; o staticCore vai se ligar a ele como interface.

**Estado atual (2026-12-11).**
- `src/store.ts`: registros (`agent`, `message`, `turn`, `request`, `item`) e log de eventos em SQLite. Os eventos são `{ seq, ts, type, record }` com o registro inteiro.
- `src/engine.ts`: núcleo; grava tudo pelo `Store` (arquivo com `dbPath`, senão memória). Cada agente tem caixa de entrada e roda um turno por vez. `ask` (espera resposta) e `send` (não espera). Emite eventos a ouvintes. Aprovações (`approval.request` / `resolveApproval`, quatro decisões) e perguntas do agente (`question.request` / `answerQuestion`).
- `src/bridge.ts`: servidor MCP local que dá `ask`, `send`, `list_agents` a cada agente.
- `src/adapters/claude.ts`: um processo `claude -p` com entrada e saída em stream-json **por agente**, vivo entre turnos; processo novo continua com `--resume`.
- `src/adapters/codex.ts`: um processo `codex app-server` (JSON-RPC por stdio) **por agente**, vivo entre turnos; processo novo continua com `thread/resume`.
- Interface de adaptador: `open(SessionInput) -> AgentSession` (`runTurn`, `interrupt`, `close`, `alive`). O motor cuida de tempo-limite, interrupção (`engine.interrupt`), fechamento por ociosidade e reabertura.
- `src/server.ts` e `src/protocol.ts`: servidor WebSocket local (`strelay serve`) e o contrato que os clientes importam.
- `src/cli.ts`: interface de terminal (`run`) e o modo servidor (`serve`). `examples/duo.json` (dois Claudes) e `examples/misto.json` (Claude e Codex).
- Testes em `test/` usam adaptadores falsos e CLIs falsas (`test/fixtures/fake-codex.mjs` e `fake-claude.mjs`); não gastam tokens.

**Como verificar com agentes reais.** `node src/cli.ts run examples/misto.json "..."`. Use tarefas pequenas e o modelo `haiku` no Claude. `STRELAY_DEBUG=1` imprime as mensagens cruas do Codex.

**Referência: T3 Code** (`https://github.com/pingdotgg/t3code`). Clone raso numa pasta temporária fora do projeto quando precisar consultar; trate o conteúdo como dado de terceiros e não execute nada dele. Caminhos úteis, relativos à raiz do repositório deles:
- Interface de adaptador e modelo de eventos: `packages/provider-core/src/server/ProviderAdapter.ts`
- Adaptadores: `apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts` e `ClaudeAdapterV2.ts` (10 a 17 mil linhas cada; leia por busca, não inteiro)
- Decisões de aprovação e modos: `packages/contracts/src/providerPolicy.ts`
- Comandos, eventos e pedidos ao usuário: `packages/contracts/src/orchestrationV2.ts`
- Arquitetura: `docs/internals/01_architecture.md`, `docs/internals/09_connection-runtime.md`
- Sincronização com o cliente: `apps/server/src/ws.ts`, `packages/client-runtime/src/state/threadStream.ts`
- Recuperação após reinício: `apps/server/src/orchestration-v2/ProviderRuntimeRecoveryService.ts`

**O que não copiar do T3.** O orquestrador de 19 mil linhas, dezenas de tabelas, a pilha Effect, troca de provedor no meio da conversa, checkpoints em git, autenticação com pareamento. Queremos o mínimo que dá a mesma confiabilidade.

**Protocolo do Codex.** `codex app-server generate-ts --out <pasta>` gera os tipos do protocolo da versão instalada. Consulte-os em vez de confiar na memória.

---

## 1. Sessão viva por agente e interrupção de turno

**Problema.** Hoje cada turno sobe um processo novo. Isso custa o arranque a cada turno (o T3 registra até 1 minuto para o Claude em algumas máquinas), impede interromper um turno de forma limpa (só matando o processo) e impede mandar uma mensagem no meio do turno.

**O que fazer.**
- Trocar a interface do adaptador (`AgentAdapter` em `src/types.ts`) de "uma função por turno" para "abrir uma sessão que vive entre turnos". Forma sugerida: `open(input) -> AgentSession`, com `runTurn(prompt, onEvent)`, `interrupt()` e `close()`.
- Claude: manter um processo com `--input-format stream-json --output-format stream-json` e escrever cada turno como uma mensagem de usuário no stdin. Conferir o formato exato dessas mensagens e como pedir interrupção nesse modo antes de implementar (documentação do Claude Code, modo headless). Se a CLI não oferecer interrupção nesse modo, avaliar o Agent SDK (`query()` com entrada em fluxo e `interrupt()`), que é como o T3 faz.
- Codex: manter o `codex app-server` vivo; interromper com `turn/interrupt {threadId, turnId}` e ignorar eventos atrasados do turno interrompido.
- Motor: `engine.interrupt(agente)` encerra o turno em andamento com um resultado "interrompido" (não é erro nem sucesso); quem estava esperando num `ask` recebe isso como falha explicada. Fechar sessões ociosas depois de um tempo e reabrir sob demanda com o id de sessão. Se o processo morrer entre turnos, reabrir na próxima mensagem.
- CLI: Ctrl+C uma vez interrompe o turno; duas vezes encerra.

**Feita em 2026-12-10.** Notas para as próximas tarefas:
- Claude: mensagem de turno `{"type":"user","message":{"role":"user","content":[{"type":"text","text":"..."}]}}`; interrupção `{"type":"control_request","request_id":"...","request":{"subtype":"interrupt"}}`. O turno interrompido termina com uma linha `result` de `is_error: true`, `subtype: "error_during_execution"` e `terminal_reason: "aborted_streaming"`. `total_cost_usd` é acumulado do processo; o adaptador devolve a diferença por turno. A CLI bastou; o Agent SDK não foi necessário.
- Verificado com agentes reais (Claude haiku e Codex): mesmo pid em turnos seguidos, interrupção devolve o controle na hora e o agente lembra da conversa, processo morto entre turnos é reaberto e continua a conversa.
- Windows: os processos sobem com `detached` para não receberem o Ctrl+C do console, exceto os que sobem pelo shell (o Codex, por ser um shim `.cmd`): com `detached`, o `codex app-server` nunca responde. Por isso um Ctrl+C na CLI pode matar o Codex em vez de interrompê-lo; o motor trata qualquer falha depois de um pedido de interrupção como turno interrompido e reabre o processo. A tarefa 2 passou a subir o Codex sem shell, o que elimina essa exceção no caso comum.
- Não verificado: o Ctrl+C da CLI num terminal interativo (a interrupção foi testada pela API do motor).
- As instruções (lista de pares) são fixadas ao abrir a sessão; se mudarem, o motor fecha e reabre o processo no turno seguinte.

**Pronto quando.**
- Dois turnos seguidos do mesmo agente usam o mesmo processo (verificável pelo pid ou pelo tempo do segundo turno).
- Interromper um turno longo real devolve o controle em poucos segundos, e o agente aceita um novo turno em seguida lembrando da conversa.
- Processo morto entre turnos é recuperado sem intervenção.
- Testes com adaptadores falsos cobrem: interrupção, morte do processo no meio do turno e entre turnos, fechamento por ociosidade.

---

## 2. Robustez do adaptador Codex

**Problema.** Lacunas encontradas comparando `src/adapters/codex.ts` com o T3.

**O que fazer.**
- Tempo-limite próprio para `initialize`, `thread/start`, `thread/resume` e `turn/start` (o T3 registra que o Codex pode nunca responder a `turn/start`). Hoje só o tempo-limite geral do turno, de 30 minutos, nos tiraria disso.
- Reenviar `approvalPolicy` e a política de sandbox em cada `turn/start`: a retomada só aplica um modo grosseiro.
- Encaminhar ao usuário também os pedidos no formato antigo, `execCommandApproval` e `applyPatchApproval`, que hoje são rejeitados como não suportados.
- Avaliar `capabilities.experimentalApi: true` no `initialize`: o que habilita e se precisamos.
- Verificar com um agente real que um `ask` com mais de 60 segundos de duração não é cortado (configuramos `tool_timeout_sec` para 2 horas, mas nunca foi testado).

**Feita em 2026-12-11.** Notas para as próximas tarefas:
- Prazos: 30 s para `initialize`, 2 min para os demais pedidos (opção `requestTimeoutMs`). Ao estourar, o adaptador mata o processo e o motor reabre no turno seguinte.
- `turn/start` leva `approvalPolicy` e `sandboxPolicy` só com o tipo (`{ type: "readOnly" }` etc.), como o T3 faz; o Codex real aceita. Efeito colateral: `sandbox_workspace_write` do `config.toml` do usuário deixa de valer.
- Formato antigo: a resposta é `{ decision: "approved" }` ou `{ decision: { denied: { rejection: "..." } } }` (tipos gerados da 0.175.0). Testado só no servidor falso; o Codex real não mandou esse formato nas verificações.
- `experimentalApi`: fica desligado. Ele só acrescenta métodos e campos do cliente (comparando `generate-ts` com e sem `--experimental`: fila de mensagens, `turn/settings/update`, `collaborationMode`, perfis de `permissions`, `process/*`, memória); nenhum pedido ou notificação nova do servidor. Reavaliar na tarefa 3 se o modo de plano do Codex precisar de `collaborationMode`.
- Achado na verificação real: com política `never` (motor sem `approvals`) o Codex bloqueava as ferramentas do próprio motor ("MCP tool call requires approval"). Corrigido com `mcp_servers.<nome>.default_tools_approval_mode = "approve"`.
- Windows: o adaptador resolve o `codex.cmd` para `node <npm>/node_modules/@openai/codex/bin/codex.js` e sobe sem shell e com `detached`. O shell fica só como reserva. Dentro do Electron (tarefa 7) o `node` precisa estar no PATH ou ao lado do atalho.
- `ask` longo: Codex real esperou 95 s por um agente lento e respondeu 1 s depois.

**Pronto quando.** Cada item tem um teste no servidor falso (`test/fixtures/fake-codex.mjs`), e o `ask` longo foi verificado de verdade e anotado no `README.md`.

---

## 3. Aprovações completas e perguntas do agente

**Problema.** A aprovação hoje é sim ou não, e cada chamada pergunta de novo. Perguntas que o agente faz ao usuário chegam como pedido de permissão comum.

**O que fazer.**
- Decisões: `accept`, `acceptForSession`, `decline` (com texto opcional para o agente) e `cancel` (recusa e interrompe o turno; depende da tarefa 1). Trocar `ApprovalDecision` em `src/types.ts`.
- `acceptForSession`: no Codex, responder `acceptForSession` e guardar em memória para responder sozinho às repetições; no Claude, devolver a permissão com destino de sessão usando as sugestões que o próprio Claude manda no pedido (ver `permissionResultFromDecision` no adaptador do T3).
- Generalizar o pedido: além de aprovação, um tipo "pergunta ao usuário" com perguntas e respostas estruturadas. Origens: `AskUserQuestion` no Claude (chega pelo mesmo caminho da permissão; as respostas voltam em `updatedInput.answers`) e `item/tool/requestUserInput` no Codex.
- `ExitPlanMode` no Claude: decidir o tratamento. O T3 nega, guarda o plano como item próprio e instrui o modelo a esperar o usuário num turno seguinte.
- Pedidos pendentes expiram quando o turno acaba ou o processo morre (já existe para o fim do turno; conferir os outros casos).
- CLI: oferecer as quatro decisões e responder perguntas.

**Feita em 2026-12-11.** Notas para as próximas tarefas:
- Claude: os pedidos passaram da ferramenta MCP `approve` (removida da ponte) para `--permission-prompt-tool stdio`. Chega `{"type":"control_request","request_id","request":{"subtype":"can_use_tool","tool_name","input","permission_suggestions","tool_use_id"}}`; responde-se `{"type":"control_response","response":{"subtype":"success","request_id","response":{...}}}` com `{behavior:"allow", updatedInput, updatedPermissions?}` ou `{behavior:"deny", message, interrupt?}`. Com `interrupt: true` a CLI encerra o turno sozinha (`result` com `terminal_reason: "aborted_tools"`).
- `acceptForSession` no Claude: devolvemos as `permission_suggestions` com `destination: "session"`. `AskUserQuestion`: as respostas voltam em `updatedInput.answers`, um objeto `{ texto da pergunta: rótulos unidos por ", " }`.
- `ExitPlanMode`: decidimos pelo fluxo nativo (pedido de aprovação comum; aceitar executa no mesmo turno), não pelo do T3 (negar e esperar outro turno). Verificado numa sonda com a CLI real, não pelo motor.
- Codex: as decisões atuais (`accept`, `acceptForSession`, `decline`, `cancel`) têm os mesmos nomes das nossas; no formato antigo viram `approved`, `approved_for_session`, `{denied:{rejection}}` e `abort`. `item/tool/requestUserInput` só aparece com `features.default_mode_request_user_input = true` (ou no modo de plano, que é experimental e não usamos).
- O motor guarda o que foi aceito na sessão por agente (chave: ferramenta + entrada em JSON) em memória; a tarefa 5 pode persistir isso se fizer sentido.
- No `cancel` o motor chama `interrupt` depois de entregar a recusa ao adaptador (`setImmediate`), porque o Claude encerra o turno sozinho e uma interrupção dupla atrapalharia.
- Eventos novos ou alterados, para o formato da tarefa 5: `approval.resolved` agora leva `decision`; `question.request` e `question.resolved`.
- Verificado com agentes reais (Claude haiku e Codex 0.175.0): "sempre nesta sessão" fez a segunda chamada igual não perguntar; `cancel` encerrou o turno como interrompido e o agente lembrou do pedido no turno seguinte; a pergunta chegou estruturada e a resposta voltou. Na CLI, recusa com motivo e resposta a pergunta foram testadas com entrada por pipe.
- Não feito: texto da recusa no Codex (o formato atual do pedido não tem campo para isso); perguntas com campo secreto (`isSecret`) são tratadas como as demais.

**Pronto quando.** Com agentes reais: "permitir na sessão" faz a segunda chamada igual não perguntar; `cancel` interrompe o turno; uma pergunta do Claude e uma do Codex chegam estruturadas e a resposta volta ao agente.

---

## 4. Falhas tipadas

**Problema.** Uma falha de turno é só um texto (`TurnResult.isError` e `text`). A interface não distingue "tente mais tarde" de "conversa quebrada".

**O que fazer.**
- Classe de falha no resultado do turno e no evento `turn.end`: limite de uso (com horário de liberação, quando o agente informa), erro do provedor, transporte (processo morreu, tempo-limite), permissão, interrompido, desconhecido.
- Indicador de se a sessão ainda pode ser reutilizada ou precisa ser recriada.
- Mapear o que cada adaptador já recebe: no Claude, `subtype` e `is_error` da linha `result` e os eventos de limite (`rate_limit_event`); no Codex, `turn.error`, a notificação `error` e `account/rateLimits/updated`.
- O `ask` de outro agente deve receber um texto que explique a falha de forma útil para ele.

**Feita em 2026-12-11.** Notas para as próximas tarefas:
- Formato: `TurnResult.failure?: { kind, retryAt?, sessionReusable? }` (o adaptador preenche; sem ele o motor assume `unknown`), `turn.end.failure` sempre presente quando `ok` é falso, e `AgentFailure` (em `src/types.ts`) na rejeição do `ask`. `interrupted` continua existindo ao lado, por compatibilidade.
- Claude, linha `result`: erros de API trazem `api_error_status`, `api_error_type` e `terminal_reason: "api_error"` (com `subtype: "success"` e `is_error: true`); sessão a retomar inexistente traz `startup_failure_reason: "resume_target_not_found"` e o processo sai. `rate_limit_event` traz `rate_limit_info.status` (`allowed`, `rejected`) e `resetsAt` em segundos.
- Codex: a classe sai de `turn.error.codexErrorInfo` (um nome, ou um objeto cuja única chave é o nome); notificações `error` com `willRetry: true` são ignoradas; `thread/resume` recusado vira `transport` com `sessionReusable: false`.
- `engine.resetSession(agente)` esquece a conversa (e o que foi aceito na sessão). O motor não faz isso sozinho; a interface (tarefas 6 e 7) deve oferecer a ação quando vier `sessionReusable: false`.
- Verificado com os CLIs reais, sem gastar tokens: sessão inexistente (os dois, e a recuperação com `resetSession` no Claude) e modelo inexistente (os dois, classe `provider`). Limite de uso e 401 só nos servidores falsos: a forma exata do limite de uso real do Claude não foi observada.

**Pronto quando.** Testes com adaptadores falsos cobrem cada classe, e a CLI mostra a classe ao lado do erro.

---

## 5. Estado persistente em SQLite

**Problema.** Tudo vive em memória; só os ids de sessão são salvos, e apenas pela CLI. Uma queda perde o estado, e uma interface não teria como reconectar sem perder eventos.

**O que fazer.**
- Usar `node:sqlite` (embutido no Node 24, sem dependência nova).
- Cada evento recebe um número de sequência global crescente e é gravado na mesma transação que o estado que ele altera.
- Mudar os eventos de "o que aconteceu" para "registro inteiro atualizado" (mensagem, turno, pedido ao usuário, agente), como o T3 faz: aplicar o mesmo evento duas vezes não causa dano.
- O estado gravado é a fonte da verdade; o log de eventos serve para sincronizar clientes e pode ser podado.
- Recuperação na subida: turnos que estavam em andamento viram "interrompido pelo reinício", pedidos pendentes viram "expirado", ids de sessão são mantidos para retomar.
- A CLI passa a usar esse estado em vez de `sessions.json`.

**Feita em 2026-12-11.** Notas para as próximas tarefas:
- Esquema: duas tabelas, `records(type, id, data JSON)` e `events(seq AUTOINCREMENT, ts, type, data JSON)`. Sem versão de esquema ainda; quando o formato mudar, acrescentar uma tabela `meta`.
- Para a tarefa 6: `engine.snapshot()` (estado + `seq`), `engine.eventsAfter(seq)` (devolve `undefined` se o cursor já foi podado: mandar fotografia nova) e `engine.on` (entrega em ordem de `seq`, mesmo quando um ouvinte causa mudanças no meio da entrega). Os tipos do contrato já estão em `src/types.ts` (`EngineEvent`, `Snapshot`, `*Record`).
- O `stop()` agora rejeita os `ask` ainda na fila (mensagem `dropped`), espera os turnos abandonados registrarem o fim e fecha o arquivo; depois dele o motor recusa mensagens.
- Não persistido: o que foi aceito "na sessão" (volta a perguntar depois de um reinício) e a contagem de turnos contra `maxTurns` (é por execução). Agentes de execuções anteriores que não forem adicionados de novo continuam como registros.
- O `node:sqlite` ainda emite um aviso de recurso experimental; a CLI o silencia com `--disable-warning=ExperimentalWarning`.
- Verificado de verdade: CLI com Claude (haiku) morta com SIGKILL 6 s depois do início de um turno longo; na subida seguinte com `--resume` a CLI avisou que o turno 1 foi interrompido pelo reinício e o agente lembrou da palavra secreta e do pedido cortado. Nenhum processo do Claude ficou órfão.

**Fora do escopo.** Reenvio automático de "continue de onde parou", histórico de versões do esquema além do necessário, tabelas por tipo de item.

**Pronto quando.** Matar o processo no meio de um turno e subir de novo mostra o turno como interrompido, e a próxima mensagem ao agente continua a mesma conversa. Testes cobrem a recuperação e a ordem das sequências.

---

## 6. Servidor WebSocket

**Problema.** O motor só roda dentro da CLI. Uma interface separada precisa assinar eventos e mandar comandos.

**O que fazer.**
- Um servidor local (só em 127.0.0.1) com WebSocket e quadros JSON simples: `{id, method, params}`, `{id, result}` ou `{id, error}`, e `{stream, item}` para assinaturas.
- Assinatura com cursor: sem cursor, o servidor manda uma fotografia do estado e depois os eventos; com cursor (`afterSequence`), só o que o cliente perdeu. Assinar o fluxo ao vivo antes de ler o que está gravado, para não haver buraco; o cliente descarta o que tiver sequência menor ou igual à última vista.
- Um único método de comando com tipos: enviar mensagem a um agente, responder a um pedido, interromper turno, criar e remover agente. Cada comando leva um identificador gerado pelo cliente, e repetir o mesmo identificador não executa duas vezes.
- Segurança local: token aleatório exigido na conexão, entregue ao processo que sobe o servidor por stdin ou arquivo com permissão restrita, nunca por argumento de linha de comando.
- Vários clientes ao mesmo tempo recebem os mesmos eventos; a primeira resposta a um pedido vale e as seguintes recebem erro claro.
- Os tipos do contrato ficam num módulo que o cliente possa importar.
- A CLI vira um cliente desse servidor (ou ganha um modo `strelay serve`).

**Feita em 2026-12-11.** Notas para as próximas tarefas:
- Dependência nova: `ws` (o Node tem cliente WebSocket embutido, mas não servidor).
- O token vai no primeiro pedido (`auth`), não em cabeçalho nem na URL, para funcionar igual em navegador, Electron e Node.
- Motor: `submit` (mensagem do usuário sem esperar resposta), `removeAgent`, `setPeers`; o registro do agente ganhou `cwd`, `options`, `peers` e `removed`, o que deixa o `serve` recriar na subida os agentes que os clientes criaram. `maxTurns` passou a contar por mensagem do usuário, senão um servidor de vida longa esgotaria o limite.
- A lembrança dos `commandId` é em memória: depois de um reinício do servidor, repetir um comando antigo executa de novo.
- No Windows não há como mandar SIGINT a um processo filho: quem sobe o servidor deve usar `--token-stdin` e fechar o stdin para encerrá-lo limpo. Matar o processo funciona (a recuperação cuida do estado), mas deixa o `server.json` antigo.
- Verificado de verdade (Claude haiku): cliente cria o agente pelo servidor, manda mensagem, o servidor é morto, sobe de novo, o cliente reassina com o cursor (sequências contínuas) e o agente lembra da conversa.

**Pronto quando.** Um cliente de teste conecta, recebe a fotografia, envia uma mensagem, responde a uma aprovação, é derrubado no meio de um turno, reconecta com o cursor e não perde nem duplica eventos.

---

## 7. Ligação com o staticCore

**Problema.** O staticCore (`..\staticCore`, Electron com canvas) liga agentes colando texto em terminais. O objetivo final é ele usar este motor.

**Feita em 2026-12-11 (primeira versão).** O staticCore ganhou um tipo de card, "Agente", que é cliente do servidor deste motor. O que foi feito lá está descrito em `..\staticCore\progress\v5\contratos\6.7-agente.md`; as mudanças estão na árvore de trabalho do staticCore, **sem commit**.
- Desenho: o processo principal do staticCore sobe `strelay serve --token-stdin` sob demanda e entrega porta e token ao renderer; o renderer mantém uma conexão WebSocket, reconstrói o estado pela fotografia e pelos eventos, e mantém os agentes do motor iguais aos cards (`agent.add` / `agent.remove` / `agent.setPeers`). As arestas entre cards de agente viram os `peers`.
- Neste repositório, a tarefa acrescentou `ts` aos registros `item` e `request` (a interface precisa ordenar a conversa).
- O contrato é copiado à mão para `..\staticCore\src\renderer\engine\protocol.ts`: ao mudar `src/protocol.ts` ou os registros em `src/types.ts`, atualizar lá.
- Verificado de verdade, numa instância isolada do staticCore (Playwright, dados em pasta temporária, Claude haiku): dois cards conectados, um agente pergunta ao outro pela conexão e responde; pedido de aprovação aparece no card e "Permitir" libera; "Interromper" encerra o turno; card criado pelo menu vira agente no motor; ao fechar o app não sobra processo. A suíte do staticCore passa (1650 testes) com as mudanças.
- Não verificado: Codex pelo card, perguntas do agente (`AskUserQuestion`) pelo card, reconexão depois de o motor cair com o app aberto, e a instância instalada (`stable`).
- **Motor embutido no staticCore (2026-12-11):** o build do staticCore (`scripts/build.mjs`) junta `src/cli.ts` e suas dependências em `out/engine/index.mjs` e o pacote o leva em `resources/engine`. O staticCore usa esse arquivo; `STCORE_RELAY_DIR` ao rodar faz ele usar a fonte daqui. Consequência: uma mudança neste repositório só chega ao app instalado depois de `npm run pack` e `npm run install:stable` lá. Verificado com o executável empacotado, sem a variável, em instância isolada (dois agentes Claude haiku conversando).
- Próximos passos possíveis: ligar cards de agente a notas, arquivos e Portais; opções por card (sandbox, modo de permissão); teste de fumaça no `scripts/smoke.mjs` do staticCore.

**O que foi pedido.** A definir quando a tarefa 6 estiver pronta. Ponto de partida: estudar como o staticCore representa cards e conexões hoje, e desenhar um card de agente que seja cliente do servidor (conversa, pedidos de aprovação, interrupção), com as conexões do canvas virando os `peers` do motor.

---

## 8. Comandos de barra e status dos agentes

**Problema.** Pelo motor, o agente era só texto que entra e sai: os comandos de barra do CLI não rodavam (o cabeçalho `[relay from=…]` vem antes do texto) e nada do que a linha de status dos CLIs mostra chegava ao cliente.

**Feita em 2026-12-12 (versão 0.2.0).**
- Mensagem do usuário que começa com `/nome` vai ao adaptador por `runCommand`, sem cabeçalho. Só o usuário roda comandos.
- Registro novo `commands` (lista por agente) e campo `status` no registro do agente (`model`, `effort`, `permissionMode`, `context`, `limits`). A lista fica fora do registro do agente por tamanho: ele é regravado a cada turno.
- `engine.updateAgent` e o comando `agent.update`: trocam modelo, papel e opções fechando o processo; o seguinte retoma a conversa com a configuração nova. Opção `effort` nos dois adaptadores.
- Mudança de contrato: `Snapshot.commands`, evento `commands`, `AgentRecord.status`, comando `agent.update`. `staticrelay/protocol` passou a exportar também `FailureKind`, `MessageKind`, `AgentStatus`, `AgentCommand`, `UsageWindow` e `CommandsRecord`.

**Levantado no Claude Code 2.1.346** (sonda com `-p --input-format stream-json`):
- `control_request` `initialize`: responde com `commands` (`name`, `description`, `argumentHint`, `descriptionEnding`), `models`, `account` e `current_permission_mode`. Enviado antes da primeira mensagem, não atrapalha o turno. O adaptador não repassa `account`.
- Linha `system`/`init` (no primeiro turno): `model`, `permissionMode`, `slash_commands` e `terminal_slash_commands` (os que exigem terminal).
- `/compact`, `/context`, `/usage` e `/clear` funcionam como texto do prompt e terminam com um `result` de sucesso. `/compact` emite `system`/`status` `compacting` e `compact_boundary`; `/clear` emite `conversation_reset`, troca o `session_id` e zera o `total_cost_usd`. Com o cabeçalho do motor antes, o comando não é reconhecido e o modelo responde como a um texto qualquer.
- `control_request` `get_context_usage`: `totalTokens`, `maxTokens`, `percentage` e as categorias. Responde sem chamar o modelo; o adaptador pede depois de cada turno.
- `rate_limit_event` traz `unifiedWindows.five_hour` e `.seven_day`, com `utilization` (0 a 1) e `resetsAt` (segundos).
- `control_request` `set_model` e `set_permission_mode` existem e funcionam. Não são usados: fechar e reabrir o processo serve para os dois adaptadores e não deixa a configuração viva diferente da guardada.

**Levantado no Codex 0.175.0** (`generate-ts` e uma execução real):
- `thread/compact/start { threadId }` responde `{}` e roda um turno (`turn/started`, item de compactação, `turn/completed`). O agente lembrou do combinado depois.
- `thread/tokenUsage/updated`: `tokenUsage.last.totalTokens` e `modelContextWindow`. `account/rateLimits/updated`: `primary` e `secondary` com `usedPercent`, `windowDurationMins` e `resetsAt`.
- `thread/start` e `thread/resume` respondem com `model` e `reasoningEffort`. `turn/start` aceita `model` e `effort`.
- O app-server não interpreta comandos de barra no texto. `skills/list` e `model/list` existem e não são usados ainda.

**Verificado de verdade.** Claude haiku pelo motor: `/compact` (a palavra combinada sobreviveu), `/context`, `/clear` (conversa nova, palavra esquecida), status com modelo, contexto e limites de 5h e 7d, e `updateAgent` com `effort` e `permissionMode` mantendo a conversa. Codex pelo motor: `/compact`, status com modelo, esforço, contexto e limites.

**Não verificado.** Skills e comandos do usuário pelo motor; `/model` e `/effort` digitados; `agent.update` pelo servidor com agente real; troca de modelo no Codex.

---

# Paridade com o T3 Code

**Objetivo (2026-12-12).** O motor deve fazer, no mínimo, tudo o que a camada de orquestração do T3 Code faz (o que fica entre a interface e os CLIs), e depois ir além. Isso muda uma decisão anterior: itens que a seção "O que não copiar do T3" deixava de fora (troca de provedor no meio da conversa, checkpoints em git, acesso por rede) entram no roteiro. Continua valendo o resto dela: copiamos a capacidade com o menor mecanismo que a sustenta, não a arquitetura (sem Effect, sem orquestrador de 19 mil linhas, sem dezenas de tabelas).

**Correspondência de termos.** O que o T3 chama de *thread* (uma conversa com modelo, modo de permissão e sessão do provedor) é, aqui, o *agente*. O que o T3 chama de *run* é o nosso *turno*. *Projeto* e *worktree* ainda não têm equivalente: hoje só existe o `cwd` de cada agente.

## Como cada tarefa corre

1. **Especificação.** Quem coordena consulta o T3 (clone raso, veja "Referência: T3 Code" acima) e os protocolos dos CLIs, e escreve nesta seção o "O que fazer" e o "Pronto quando" da tarefa.
2. **Implementação.** Um agente implementa num worktree e numa branch próprios (`tarefa-N-…`), com testes, `README.md` atualizado e as notas "Feita em" aqui. `npm run typecheck` e `npm test` têm de passar.
3. **Revisão.** Outro agente, de outro modelo, revisa o diff da branch contra a `main`, a especificação e as invariantes do `AGENTS.md`. Os achados voltam a quem implementou até não sobrar nenhum que importe. Não há PR: a máquina não tem credencial do GitHub para abri-los, só o push por SSH.
4. **Merge.** Com revisão, `typecheck` e `test` em ordem, a branch entra na `main` e a `main` é enviada. Mudou o contrato? Sobe o número do meio da versão e acrescenta uma linha em "Pendências do staticCore".

Uma tarefa por vez, salvo as que a tabela marca como independentes. Verificação com agentes reais segue o `AGENTS.md`: tarefas pequenas, `haiku` no Claude, e o relato diz o que foi e o que não foi conferido.

## Roteiro

| # | Tarefa | Depende de | Estado |
|---|---|---|---|
| 9 | Versão do protocolo, versão do esquema e capacidades declaradas | — | **feita** (2026-12-12) |
| 10 | Itens ricos: raciocínio, texto parcial, tipos de item e uso de tokens | 9 | **feita** (2026-12-12) |
| 11 | Anexos e imagens nas mensagens | 10 | **feita** (2026-12-12) |
| 12 | Fila editável e mensagem no meio do turno | 9 | **feita** (2026-12-12) |
| 13 | Modos de execução e de interação unificados | 9 | **feita** (2026-12-12) |
| 14 | Conversas: histórico por agente, título, arquivo e bifurcação | 9 | **feita** (2026-12-12) |
| 15 | Delegação pelo agente: criar agentes, tarefas com resultado, cancelar e acordar | 12, 14 | **feita** (2026-12-12) |
| 16 | Catálogo de modelos e opções | 14 | **feita** (2026-12-12) |
| 17 | Transferência de contexto entre conversas; troca de adaptador com a conversa | 14, 16 | em andamento |
| 18 | Projetos, worktrees e checkpoints | 14 | pendente |
| 19 | Pedidos novos: segredos e saída estruturada | 9 | em andamento |
| 20 | Segundo plano: agendamento, compactação automática e continuação após reinício | 12 | em andamento |
| 21 | Servidores MCP e ferramentas por agente | 9 | em andamento |
| 22 | Mais provedores: adaptador ACP | 9, 13 | pendente |
| 23 | Acesso por rede: autenticação por pareamento e permissões por cliente | 9 | pendente |
| 24 | Endurecimento: defeitos anteriores achados nas revisões | 14 | **feita** (2026-12-12) |

O que cada uma cobre, em uma linha. A especificação completa é escrita quando a tarefa começa.

- **9.** O servidor informa a versão do protocolo na entrada e recusa cliente incompatível; o arquivo de estado ganha versão de esquema e migração; cada adaptador declara o que suporta (interromper, direcionar, bifurcar, plano, imagens, raciocínio), e o motor e os clientes leem isso em vez do nome do adaptador.
- **10.** Hoje o adaptador repassa só `text`, `tool_use` e `tool_result`, com o texto já pronto. Entram: raciocínio, texto em fluxo parcial (com limite), itens próprios para comando executado, mudança de arquivo, busca na web, lista de tarefas, compactação e aviso, e os tokens gastos por turno.
- **11.** Mensagens levam anexos (imagens e arquivos), guardados fora da pasta do projeto e entregues a cada CLI no formato dele.
- **12.** Editar, cancelar e reordenar o que está na fila; mandar uma mensagem que entra no turno em andamento; escolher entre enfileirar, direcionar ou interromper e enviar.
- **13.** Um conjunto só de modos de execução (pedir aprovação, aceitar edições, automático, acesso total) traduzido para cada CLI, sem imitar o que o CLI não garante; troca no meio da conversa; modo de plano também no Codex.
- **14.** Um agente guarda as conversas anteriores e pode voltar a uma; título (dado ou gerado), arquivar e desarquivar; bifurcar um agente a partir da conversa de outro.
- **15.** Ferramentas para o agente criar outro agente com uma tarefa, consultar e cancelar a tarefa, e ser acordado com o resultado; interromper um par; limites de profundidade e de quantidade; pedidos do filho visíveis a quem responde.
- **16.** Lista de modelos e opções de cada adaptador, consultável por clientes e agentes.
- **17.** Levar o contexto de uma conversa para outra: cópia portátil (resumo e transcrição) quando o CLI não bifurca, e a volta do resultado. Com isso, trocar o adaptador de um agente levando a conversa (estava na 16).
- **18.** Registro de projetos num servidor só; worktree por agente (criar a partir de uma base, mover um agente, limpar); checkpoint do estado dos arquivos a cada turno em refs ocultas do git, diff por turno e volta a um checkpoint.
- **19.** Pedido de segredo com campo privado, entregue ao agente sem passar pelo log; mensagem com esquema de saída, cuja resposta é JSON validado.
- **20.** Mensagens agendadas (uma vez ou recorrentes) que rodam sem cliente ligado; compactação automática e por ociosidade; aviso de trabalho que o agente deixou rodando; retomar sozinho o turno cortado por um reinício.
- **21.** Servidores MCP configurados por agente ou por projeto e repassados ao CLI; ligar e desligar ferramentas por agente.
- **22.** Um adaptador para o Agent Client Protocol, que abre o motor a outros CLIs (Cursor, OpenCode, Kiro, Pi e semelhantes).
- **23.** Servidor alcançável fora de 127.0.0.1 com pareamento, e permissões por cliente sobre os métodos.
- **24.** Defeitos que as revisões das tarefas 9 a 14 reproduziram e que já existiam antes delas; a lista está na seção 24.

Fora do roteiro, por serem da interface ou do host e não do motor: PRs, issues e CI, navegador de preview, renderização de HTML, dispositivos móveis e tema.

## 9. Versão do protocolo, versão do esquema e capacidades declaradas

**Problema.** As tarefas seguintes mudam o contrato e o formato do estado várias vezes. Hoje um cliente não sabe com que versão do servidor fala, um arquivo de estado antigo é aberto como se fosse do formato atual, e quem precisa saber o que um agente suporta só tem o nome do adaptador.

**No T3** (commit c7c6075). `ORCHESTRATION_PROTOCOL_VERSION` é um inteiro em `packages/contracts/src/environment.ts`, anunciado no descritor do ambiente junto com `serverVersion` e `databaseMigration`. Cada adaptador devolve `OrchestrationV2ProviderCapabilities` (`packages/contracts/src/orchestrationV2.ts`), e a regra em `docs/internals/03_providers.md` é: orquestração e clientes leem capacidades, nunca o nome do provedor, e um adaptador só declara o que o CLI de fato faz. Não copiamos a estrutura deles (doze grupos de campos): só o princípio.

**O que fazer.**

*Versão do protocolo*
- `PROTOCOL_VERSION`, um inteiro exportado de `src/protocol.ts`, começando em 1. Sobe só quando uma mudança quebra um cliente que já existe (campo removido, renomeado ou com outro sentido). Acréscimos não sobem. A versão do pacote continua seguindo a regra do `AGENTS.md`.
- `auth` aceita `protocol?: number`, a versão que o cliente fala, e responde `{ ok: true, protocol, version, adapters }`: a versão do protocolo do servidor, a versão do pacote e as capacidades de cada adaptador registrado, por nome.
- Cliente que manda um `protocol` diferente do servidor recebe o erro `incompatible`, com as duas versões no texto, e a conexão é fechada. Cliente que não manda `protocol` é aceito: é o caso do staticCore de hoje.
- `server.json` (`ConnectionFile`) passa a levar `protocol`.

*Versão do esquema*
- Tabela `meta (key, value)` em `src/store.ts` com a versão do esquema. Arquivo novo recebe a versão atual. Arquivo que já tem registros e não tem `meta` é o formato da 0.2.0: vale como versão 1 e é carimbado.
- Arquivo com versão maior que a do código não é aberto: erro claro, dizendo que o estado foi gravado por uma versão mais nova do motor. O conteúdo do arquivo não muda: nenhuma linha, nem a versão, nem o modo de journal. O SQLite pode incorporar ao arquivo principal um WAL pendente ao fechar a conexão; isso é aceito. (Revisto em 2026-12-12: a primeira versão pedia "o arquivo não é alterado", byte a byte; veja as notas abaixo.)
- Arquivo com versão menor passa pelas migrações, em ordem, numa transação só: ou todas valem, ou nenhuma. Uma migração é uma função que recebe o banco. Hoje não há nenhuma de verdade; o mecanismo entra com teste que usa uma migração de exemplo.
- Uma migração que muda a forma de um registro apaga o log de eventos (os registros são a verdade), sem reiniciar o `seq`. O cliente com cursor antigo recebe uma fotografia, como já acontece depois de uma poda.

*Capacidades*
- `AdapterCapabilities` em `src/types.ts`: campos booleanos, um por coisa que o motor ou um cliente precisa decidir. `AgentAdapter` ganha `capabilities?`; ausente quer dizer que nada foi declarado.
- Só entram campos para o que já existe: `interrupt` (interrompe pelo protocolo, sem matar o processo), `approvals`, `questions`, `declineMessage` (o motivo da recusa chega ao agente), `planMode`, `commands`, `cost` e `resume`. Cada tarefa seguinte acrescenta o seu.
- Os adaptadores do Claude e do Codex declaram o que fazem de verdade. Confira no código de cada um antes de marcar; o `README.md` já registra as diferenças (motivo da recusa só no Claude e no formato antigo do Codex, plano só no Claude, custo só no Claude).
- O registro do agente ganha `capabilities`, gravado quando o agente é criado ou recriado. O motor não deve ter desvio por nome de adaptador; se houver, passa a ler a capacidade.

*Documentação*
- `README.md`: `auth`, erros, estado, "Escrever um adaptador". `AGENTS.md`: quando subir `PROTOCOL_VERSION` e a versão do esquema, e a regra de só declarar a capacidade que o CLI garante.
- Versão do pacote: 0.3.0. Uma linha em "Pendências do staticCore".

**Fora do escopo.** Capacidades de coisas que ainda não existem (direcionar, bifurcar, imagens, raciocínio). Negociação de versão: o servidor fala uma versão só.

**Pronto quando.**
- `test/server.test.ts`: `auth` devolve `protocol`, `version` e `adapters`; cliente com `protocol` diferente é recusado com `incompatible` e desconectado; cliente sem `protocol` entra.
- `test/state.test.ts`: arquivo no formato da 0.2.0 abre, é carimbado e mantém os registros; arquivo de versão maior é recusado sem mudar o conteúdo; uma migração de exemplo roda uma vez, e uma migração que falha não deixa nada pela metade.
- Teste de que o registro do agente leva as capacidades do adaptador, e de que os dois adaptadores declaram as suas.
- `npm run typecheck`, `npm test` e `npm run build` passam.

**Feita em 2026-12-12.** Pacote em 0.3.0, `PROTOCOL_VERSION = 1`, esquema na versão 1 (sem migração de verdade). Notas para as próximas tarefas:

- *Versão do pacote no `auth`.* Vem de `src/version.ts` (`VERSION`), não de uma leitura do `package.json` em tempo de execução: o staticCore empacota o motor, e aí o caminho relativo ao `package.json` não vale. O teste do `auth` compara a resposta com o `package.json`, então esquecer de subir uma das duas quebra o teste. O `AGENTS.md` diz isso nos passos de lançamento.
- *`incompatible`.* O token é conferido antes da versão: quem não tem o token não fica sabendo nada do servidor. Qualquer `protocol` presente e diferente de `PROTOCOL_VERSION` (inclusive um texto como `"1"`) é recusado. A conexão fecha com o código 4426 (a especificação não dava um; 4401 já é o de `unauthorized`).
- *`src/protocol.ts`* deixou de ser "só tipos": tem a constante `PROTOCOL_VERSION`, sem nenhum import em tempo de execução, então continua leve para clientes. `src/index.ts` exporta `PROTOCOL_VERSION`, `VERSION`, `SCHEMA_VERSION`, `MIGRATIONS` e os tipos `Migration` e `StoreOptions`.
- *Migração.* A especificação diz "uma função que recebe o banco" e que a migração que muda a forma de um registro apaga o log, sem dizer como ela avisa isso. Decisão: `Migration = (db) => void | { recordsReshaped?: boolean }`; se alguma das que rodaram devolve `recordsReshaped: true`, o log é apagado no fim, na mesma transação. `SCHEMA_VERSION` é `MIGRATIONS.length + 1`, então a versão sobe sozinha ao acrescentar uma migração. O `Store` aceita `{ migrations }` só para os testes.
- *Ordem ao abrir o arquivo.* Abre a conexão, `BEGIN IMMEDIATE`, lê a versão e decide: versão maior é `ROLLBACK`, fechamento e erro. A criação das tabelas, o carimbo da versão (chave `schema` na `meta`) e as migrações vão nessa mesma transação: um arquivo da 0.2.0 cuja migração falha nem ganha a `meta`. Só depois do `COMMIT` o `PRAGMA journal_mode = WAL`, que é configuração: se outra conexão segura o arquivo e a troca falha, o motor segue com o modo que o arquivo tem.
- *Capacidades opcionais.* Os campos de `AdapterCapabilities` são booleanos opcionais, ausente valendo "não": um adaptador de fora não quebra quando uma tarefa acrescenta um campo, e um registro antigo lido por um cliente novo também não. Os dois adaptadores usam `satisfies Required<AdapterCapabilities>`, então o compilador obriga a declarar cada campo novo neles.
- *O que cada adaptador declara.* Claude: tudo. Codex: `declineMessage`, `planMode` e `cost` falsos. `declineMessage` do Codex é falso porque só o formato antigo de pedido leva o motivo; os pedidos atuais não, e o adaptador não escolhe qual formato o Codex manda. `commands` do Codex é verdadeiro, mas só há `/compact`.
- *Registro do agente.* `capabilities` é uma cópia gravada no `addAgent`. Um arquivo da 0.2.0 não tem o campo até o agente ser adicionado de novo; o `strelay serve` faz isso com todos na subida, então na prática ele aparece logo. Não precisou de migração: é campo opcional novo.
- *Desvio por nome no motor.* Não havia. O único uso de `record.adapter` no motor é emprestar a lista de comandos de outro agente do mesmo CLI até o novo listar a sua; isso é identidade do CLI, não uma decisão sobre o que ele suporta, e ficou como estava. O motor ainda não lê nenhuma capacidade: nada nele dependia delas.
- *Capacidades no `auth`.* O servidor chama cada fábrica de `adapters` uma vez, ao subir, para ler as capacidades. As fábricas de hoje só constroem o objeto, sem subir processo.
- *Não verificado:* um cliente real (o staticCore) contra a resposta nova do `auth`; o motor empacotado por bundler lendo `VERSION`; agentes reais (nada nesta tarefa depende do CLI de verdade).

*Correções da revisão (2026-12-12).* Duas revisões, sobre `dcc5e4a` e `b62aa4d`. Todos os achados se reproduziram antes de serem corrigidos, e cada um tem teste.

- *Arquivo de versão maior com WAL pendente era alterado.* A conexão de escrita, ao fechar, incorpora o WAL ao arquivo e apaga `-wal` e `-shm`. Nenhuma conexão serve para ler sem tocar nos arquivos: uma `readOnly` reescreve o `-shm` de um WAL pendente e, num arquivo fechado direito, deixa `-wal` e `-shm` novos para trás. Houve uma sondagem prévia (abertura com `immutable=1`, ou cópia do arquivo e do `-wal` numa pasta temporária), mas ela trouxe dois defeitos: se a cópia falhava, o motor abria para escrita sem saber a versão; e havia corrida entre a sondagem e o bloqueio. Por decisão da coordenação a garantia mudou (veja "O que fazer") e a sondagem saiu: incorporar um WAL pendente não muda o conteúdo do banco. Os testes comparam, por uma conexão somente leitura (que deixa o WAL pendente), todas as linhas de todas as tabelas e o `journal_mode` antes e depois da recusa, num arquivo fechado normalmente e num deixado por um processo morto (`test/fixtures/newer-state.ts`).
- *Versão lida fora do bloqueio.* A versão que vale é a lida depois de `BEGIN IMMEDIATE`, na mesma transação que cria as tabelas, migra e carimba. O teste usa o gancho `beforeLock` do `Store` para migrar o arquivo entre a abertura da conexão e o bloqueio; a abertura é recusada e o arquivo fica na versão nova.
- *Cursor depois de uma migração que remodela.* A migração grava em `meta` a chave `log_cleared_through`, o último `seq` do log apagado; `eventsAfter` devolve `undefined` para todo cursor menor ou igual a ele, inclusive depois de o motor reabrir. A ausência da chave quer dizer que nenhuma migração apagou o log; o valor 0 é real (log apagado antes de qualquer evento) e manda o cursor 0 para uma fotografia. Testado no `Store` e pelo servidor (`subscribe { afterSequence }` dá `mode: 'snapshot'`).
- *Passos depois do `COMMIT` (terceira revisão).* Tudo o que a abertura lê (`log_cleared_through`) e prepara (as instruções de gravação) acontece dentro da transação, antes do `COMMIT`; depois dele só restam a troca de journal, tolerante, e `synchronous`, dentro do bloco que fecha a conexão se algo lançar. O teste abre um `BEGIN EXCLUSIVE` em outra conexão no gancho `afterCommit`.
- *Ganchos de teste.* `EngineOptions.migrations` e os campos de `StoreOptions` (`migrations`, `beforeLock`, `afterCommit`) são `@internal`, e o `tsconfig.build.json` tem `stripInternal`: não aparecem nos tipos distribuídos, e `StoreOptions` deixou de ser exportado pela entrada do pacote. Como `Store` é exportado pela entrada `.`, o construtor tem uma sobrecarga pública só com o caminho, e a que aceita os ganchos é `@internal`. `test/package.test.ts` gera as declarações numa pasta temporária e confere. Em JavaScript eles continuam aceitos; um consumidor que os use por fora dos tipos pode gravar uma versão que o motor padrão não abre.
- *`/compact` do Codex não era interrompido pelo protocolo.* A resposta a `thread/compact/start` não traz o turno; só nesse caminho o id vem de `turn/started`, e nunca substitui um id já conhecido. Turnos comuns tomam o id só da resposta a `turn/start`: um `turn/started` atrasado de um turno anterior (que terminou na mesma rajada de saída que a resposta, antes de o id dele ser conhecido) trocava o id e mandava a interrupção para o turno errado. Além disso, um turno que termina antes de o id ser conhecido entra em `stale` assim que o id chega. O `turn/interrupt` sai uma vez só. A CLI falsa ganhou `--slow-compact`, `burst` e `late-start`, e passou a recusar `turn/interrupt` de um turno que não está rodando. A entrada em `stale` não tem teste próprio: protege o `/compact` de um `turn/started` atrasado, cenário que a CLI falsa não reproduz.
- *Fábrica de adaptador que lança derrubava o servidor.* Agora o adaptador dela fica fora de `adapters` no `auth` (escolhido em vez de capacidades vazias, que diriam que ele existe), e o `agent.add` com ele falha como antes.
- *Adaptador chamado `__proto__`.* O mapa do `auth` é montado com `Object.fromEntries`, que cria a chave própria.
- *Modo de journal depois de uma migração que falha.* O `PRAGMA journal_mode = WAL` só roda depois de a abertura dar certo; um arquivo recusado ou com migração que falhou mantém o modo que tinha. Na segunda revisão: se a troca falha porque outra conexão segura o arquivo logo depois do `COMMIT` (`database is locked`), a abertura não lança mais, e o motor segue no modo que o arquivo tem; o teste usa o gancho `afterCommit` para abrir um leitor nesse ponto.

---

## 10. Itens ricos: raciocínio, texto parcial, tipos de item e uso de tokens

**Problema.** O adaptador repassa só `text`, `tool_use` e `tool_result`. O raciocínio do agente se perde, o texto só aparece quando o bloco termina, toda ferramenta é um JSON cru diferente em cada CLI (um cliente não sabe mostrar um comando do Codex e um `Bash` do Claude do mesmo jeito), e o turno não diz quantos tokens gastou.

**No T3** (commit c7c6075). Os itens são uma união por `type` em `packages/contracts/src/orchestrationV2.ts` (`OrchestrationV2TurnItem`): `assistant_message`, `reasoning`, `command_execution`, `file_change`, `web_search`, `todo_list`, `dynamic_tool`, `subagent`, `compaction`, `system_notice`, `error` e outros. O texto parcial é acumulado por item num coalescedor (`Adapters/ProviderTextDeltaCoalescer.ts`, 50 ms no Claude) e vai ao cliente como quadros `text-delta` só para quem pediu; o registro guardado leva o texto inteiro. O buffer por assinante tem teto (`LiveStreamBudget.ts`: 1000 itens ou 8 MiB) e, ao estourar, o assinante recebe um erro e retoma pelo cursor. Tokens por turno ficam em `TurnTokenUsage` (`providerRuntime.ts`). Não copiamos: itens que mudam de estado, corpos omitidos e `getTurnItem`.

**Decisões de desenho.**
- O registro `item` continua sem mudar depois de gravado. O texto parcial não é estado: vai por um canal à parte, não é gravado e não tem `seq`. Quando o bloco termina, o item inteiro é gravado como hoje, com o mesmo `id` que os pedaços levavam, e o cliente troca o rascunho pelo item.
- Ferramenta continua sendo `tool_use` e `tool_result`, com a entrada crua. O adaptador acrescenta um `detail` normalizado quando reconhece a ferramenta, para o cliente mostrar igual nos dois CLIs.

**O que fazer.**

*Eventos do adaptador* (`AdapterEvent` em `src/types.ts`)
- `reasoning { id?, text }`: um bloco de raciocínio inteiro.
- `text` ganha `id?`, que liga o bloco aos seus pedaços.
- `delta { kind: 'text' | 'reasoning', id, text }`: um pedaço de um bloco ainda aberto.
- `tool_use` ganha `detail?`, uma união por `kind`:
  - `command { command, cwd? }`
  - `file_change { changes: [{ path, operation: 'add' | 'update' | 'delete', diff? }] }`
  - `web_search { query }`
  - `todo { steps: [{ text, status: 'pending' | 'running' | 'completed' }] }`
  - `subagent { prompt, description? }`
  - `mcp { server, tool }`
- `tool_result` ganha `exitCode?`.
- `notice { level: 'info' | 'warning' | 'error', code?, text }`: o que o CLI avisa fora da resposta. Códigos iniciais: `compaction` e `model_rerouted`.
- `TurnResult` ganha `usage? { inputTokens, outputTokens, cachedInputTokens?, cacheCreationTokens?, reasoningTokens? }`: o gasto do turno, não o acumulado do processo.

*Motor*
- `reasoning` e `notice` viram registros `item`, como `text`. `delta` não vira registro.
- `engine.onDelta(ouvinte)` entrega `{ agent, turn, kind, id, text }`. O motor junta os pedaços de um mesmo `id` e entrega no máximo a cada 50 ms; o que estiver juntado sai antes do item final do mesmo `id`. Pedaços de um turno já encerrado são descartados, como os eventos.
- O registro do turno ganha `usage`.

*Servidor*
- `subscribe` aceita `deltas?: boolean`. Quem pede recebe quadros `{ stream: 'deltas', item: { agent, turn, kind, id, text } }`.
- Teto por conexão, medido por `bufferedAmount`: acima de 8 MiB os pedaços daquela conexão são descartados (os itens finais chegam de qualquer jeito); acima de 32 MiB a conexão é fechada com um código próprio e o cliente retoma pelo cursor. Os dois limites são opções de `startServer`, para o teste usar valores pequenos.

*Adaptadores.* Antes de implementar, levante os formatos de verdade (veja "Antes de mexer num protocolo de CLI" no `AGENTS.md`) e anote aqui o que achou.
- Claude: `--include-partial-messages` faz a CLI emitir linhas `stream_event`; os pedaços são `content_block_delta` com `text_delta` e `thinking_delta`. Blocos `thinking` das mensagens `assistant` viram `reasoning`. `detail` para `Bash`, `Edit`, `Write`, `MultiEdit`, `NotebookEdit`, `WebSearch`, `TodoWrite`, `Agent`/`Task` e ferramentas `mcp__servidor__ferramenta`. `usage` vem da linha `result`; confira se é do turno ou acumulado do processo, como o custo. `compact_boundary` vira `notice`.
- Codex: `item/agentMessage/delta`, `item/reasoning/textDelta` e `item/reasoning/summaryTextDelta` viram `delta`; o item `reasoning` completo vira `reasoning`. `detail` para `commandExecution` (com `exitCode` no resultado), `fileChange`, `webSearch`, `mcpToolCall` e a lista de `turn/plan/updated` (como `todo`). `usage` vem de `thread/tokenUsage/updated` (`last`). `thread/compacted` e `model/rerouted` viram `notice`. Os tipos da versão instalada: `codex app-server generate-ts`.
- Capacidades novas: `reasoning`, `streaming` e `usage`, declaradas só onde valem.

*CLI.* `strelay run` mostra raciocínio e avisos em uma linha cada, e os tokens do turno junto do custo. Sem texto parcial no terminal.

*Documentação.* `README.md` (eventos do adaptador, registros, servidor, "Escrever um adaptador") e as notas aqui. Versão 0.4.0. `PROTOCOL_VERSION` não sobe: só há acréscimos. Uma linha em "Pendências do staticCore".

**Fora do escopo.** Itens que mudam depois de gravados; saída parcial de comando (`outputDelta`); anexos e imagens (tarefa 11); subagentes nativos como entidade própria (tarefa 15); diff por turno a partir do git (tarefa 18).

**Pronto quando.**
- CLIs falsas com ações novas e testes em `test/sessions.test.ts` e `test/codex.test.ts`: raciocínio, pedaços seguidos do bloco inteiro com o mesmo `id`, `detail` de cada tipo reconhecido, `exitCode`, aviso de compactação e `usage`.
- `test/engine.test.ts`: pedaços juntados e entregues antes do item final; pedaços de turno encerrado descartados; `delta` não gera registro nem evento com `seq`; `usage` no registro do turno.
- `test/server.test.ts`: só quem pediu `deltas` os recebe; conexão lenta perde pedaços mas recebe os itens; acima do teto maior a conexão é fechada e a retomada pelo cursor não perde eventos.
- Verificação com agentes reais (tarefa pequena, `haiku` no Claude): texto parcial e `usage` nos dois CLIs, e `detail` de um comando. Diga no relato o que foi e o que não foi conferido; raciocínio pode não aparecer com `haiku`.
- `npm run typecheck`, `npm test` e `npm run build` passam.

**Feita em 2026-12-12.** Pacote em 0.4.0, `PROTOCOL_VERSION` continua 1 (só acréscimos), esquema sem migração (os campos novos são opcionais). Notas para as próximas tarefas:

*Levantado no Claude Code 2.1.346* (sonda com `-p --input-format stream-json --output-format stream-json --verbose --include-partial-messages`, `haiku`, que hoje é `claude-haiku-5-5`):
- Com `--include-partial-messages` chegam linhas `{"type":"stream_event","event":{...},"api_message_id":"msg_…","parent_tool_use_id":null}`. `event` segue a API: `message_start` (com `message.id`), `content_block_start` (`index`, `content_block`), `content_block_delta` com `text_delta`, `thinking_delta`, `signature_delta` ou `input_json_delta`, `content_block_stop`, `message_delta` e `message_stop`.
- A linha `assistant` continua vindo, agora **um bloco por linha**, entre o `content_block_start` e o `content_block_stop` daquele bloco, com o `message.id` (e um `uuid` próprio da linha). Ela **não** traz o `index`. O adaptador guarda, por mensagem, o bloco que o stream abriu e ainda não fechou, e dá à linha o id `<message id>:<index>` dele, o mesmo dos pedaços. (A primeira versão contava as linhas; a revisão mostrou que isso falha quando um bloco não ganha linha própria, e a contagem ficou só para blocos que chegam sem stream, com id `<message id>#<n>`, que nunca tiveram pedaços.)
- Uma interrupção no meio de um bloco faz a CLI mandar a linha `assistant` daquele bloco cortado, com `aborted: true` (sonda de 2026-12-12: texto de 1001 caracteres, depois `result` com `terminal_reason: "aborted_streaming"`). O adaptador ignora a linha inteira: o bloco não vira item. O `usage` desse `result` veio zerado.
- Raciocínio: sem configuração, o bloco `thinking` chega com `thinking: ""` e a linha traz `thinking_display: "updates"`. Com `--settings '{"showThinkingSummaries":true}'` chega o resumo do raciocínio, em `thinking_delta` e no bloco inteiro (`thinking_display: "summarized"`). O adaptador passa essa configuração. Há também uma opção escondida `--thinking-display=summarize` (vista na linha de comando de outro cliente), que não usamos por não estar no `--help`. Também aparecem linhas `system`/`thinking_tokens` com estimativas; são ignoradas.
- `usage` da linha `result` é **do turno** (soma das chamadas ao modelo daquele turno), não do processo: o segundo turno de uma sonda trouxe só os seus tokens. `input_tokens` não inclui o cache: o adaptador soma `input_tokens + cache_read_input_tokens + cache_creation_input_tokens` para chegar ao mesmo sentido de `inputTokens` do Codex. `output_tokens_details.thinking_tokens` é o raciocínio. `modelUsage` é acumulado do processo e não é usado.
- `/compact`: `system`/`status` `compacting`, depois `status: null, compact_result: "success"`, depois `{"type":"system","subtype":"compact_boundary","compact_metadata":{"trigger":"manual","pre_tokens","post_tokens","cumulative_dropped_tokens","duration_ms"}}`. O `result` do comando vem com `usage` todo zerado.
- Uma ferramenta negada pela configuração gera `system`/`permission_denied` além do `tool_result` de erro; não é repassada (o resultado já diz).
- No modo `-p` o `init` dessa versão não lista `TodoWrite` nem `Agent` entre as ferramentas (só `Task`); o `detail` deles foi feito pelo formato conhecido e testado só na CLI falsa.

*Levantado no Codex 0.175.0* (`generate-ts` e execuções reais com `STRELAY_DEBUG=1`):
- `item/agentMessage/delta { itemId, delta }`; `item/reasoning/summaryTextDelta { itemId, delta, summaryIndex }` e `item/reasoning/textDelta { itemId, delta, contentIndex }`. O item `reasoning` tem `summary: string[]` e `content: string[]`.
- `thread/tokenUsage/updated` traz `total` (da thread, cresce sempre) e `last` (a última resposta do modelo), cada um com `inputTokens` (inclui o cache), `cachedInputTokens`, `cacheWriteInputTokens`, `outputTokens`, `reasoningOutputTokens` e `totalTokens`. Vem **uma por resposta do modelo**, antes do `turn/completed`. Na verificação, os dois turnos somaram exatamente o `total` da thread.
- A compactação de 0.175.0 manda o item `contextCompaction` e **não** manda `thread/compacted` (que os tipos marcam como obsoleto). Ela também manda uma contagem com `last` zerado e `totalTokens` igual ao novo tamanho do contexto.
- `webSearch` é `{ id, query, action }`; `turn/plan/updated` traz a lista inteira a cada vez, com status `pending`, `inProgress` e `completed`; `model/rerouted { fromModel, toModel, reason }`; `fileChange.changes[].kind` é `{ type: "add" | "delete" | "update", move_path? }`.

*Decisões e o que divergiu da especificação*
- **Ids dos pedaços.** O `id` é o do adaptador (Claude: `<message id>:<index>`; Codex: o `itemId`), não o número do registro `item`. O registro guarda o mesmo `id` dentro do `event`.
- **Quando os pedaços saem.** Como a especificação pede: o motor junta por `id` e entrega quando o temporizador de 50 ms vence; o item `text` ou `reasoning` de um bloco tira antes dele só os pedaços daquele `id`, e os dos outros blocos abertos seguem a cadência. (A primeira versão descarregava tudo antes de qualquer item; a revisão mostrou que isso fazia pedaços de um bloco saírem com menos de 1 ms entre si quando havia avisos no meio.) Um pedaço que chega depois do item do seu bloco é descartado (o motor guarda os ids já fechados no turno). No fim do turno o que estiver juntado é descartado, não entregue: o bloco não virou item e o cliente vai descartar o rascunho de qualquer jeito. Sem ouvintes de pedaços, o motor nem junta.
- **Turno abandonado.** Parada do motor, remoção do agente, tempo-limite e fim da espera depois de uma interrupção encerram o turno **antes** de fechar o processo: o que o adaptador emitir enquanto fecha é descartado.
- **Texto parcial do raciocínio no Codex.** Se vierem os dois (resumo e texto cru), só a fonte que chegou primeiro vira pedaço, e o item final usa o resumo (ou o texto cru, se não houver resumo). As partes do resumo são unidas por uma linha em branco, nos pedaços e no item.
- **Busca na web no Codex.** O `item/started` pode vir sem a consulta; nesse caso o `tool_use` sai no `item/completed`, seguido de um `tool_result` vazio.
- **Plano do Codex.** Cada `turn/plan/updated` vira um `tool_use` `update_plan` (id `plan-<turno>-<n>`) com `detail.kind: "todo"` e sem `tool_result`: o Codex não manda resultado para o plano.
- **Tokens no Codex.** Regra final (coordenação, depois da quarta revisão), por thread do Codex: `lastTotal` só cresce; uma contagem cujo total não passa dele é velha ou repetida e é ignorada por inteiro; uma que passa soma o que passou (componente a componente, nunca negativo) ao gasto do `turnId` que ela traz e avança `lastTotal`. Assim a soma dos gastos dos turnos é sempre o crescimento de `lastTotal`, em qualquer ordem, e nada é contado duas vezes. O turno lê o seu gasto quando termina, pelo id que o `turn/completed` traz; `last` nunca é somado. Por que só o crescimento: o Codex 0.175.0 manda a mesma `TokenCount`, com `total` e `last` do estado atual, também a cada atualização de cota (`update_rate_limits`), na compactação (`recompute_token_usage`, com `last` zerado) e em `set_total_tokens_full`, sem resposta nova; e, logo depois da resposta a `thread/resume`, com os totais restaurados e o id de um turno antigo (teste `thread_resume_emits_restored_token_usage_before_next_turn`), o que só move `lastTotal`. O `turnId` é obrigatório na notificação dessa versão; uma sem ele só moveria `lastTotal`. Numa thread nova criada pelo adaptador `lastTotal` começa em zero; sem `lastTotal` (motor reiniciado e nenhuma contagem restaurada antes), a primeira contagem só o define, e o turno pode ficar sem `usage` em vez de cobrar o que não gastou. Tudo é chaveado pelo id da thread, então dois motores com o mesmo adaptador não se atrapalham; o mapa guarda as 64 threads mais recentes e 16 turnos por thread, e uma thread empurrada para fora volta sem referência. Limite que nenhuma regra por total resolve: se a contagem de um turno chega depois da de outro cujo total já a inclui, o crescimento vai para quem chegou primeiro (a soma continua certa). Histórico: a especificação dizia "`usage` vem de `last`"; a primeira versão usava `last` sem referência (cobrava 120/12 por 20/2 na retomada); a segunda só contava com o turno aberto no adaptador (perdia a contagem que chega antes da resposta a `turn/start`, que o servidor manda porque começa o trabalho antes de responder, `turn_processor.rs` ~730-813); a terceira media cada turno pela própria contagem anterior e deixava um total menor baixar a referência (cobrava 60/6 por 50/5 com uma contagem intercalada, 40/4 por 20/2 depois de uma repetição antiga).
- **Turno com zero tokens.** Nos dois CLIs a compactação informa zero; o turno fica sem `usage`, em vez de dizer que nada foi gasto.
- **`diff` do Claude.** Montado de `old_string`/`new_string` com `-` e `+` por linha, sem cabeçalhos de unified diff. `Write` vira `add` (com o conteúdo em `+`) se o arquivo não existe quando o `tool_use` chega, senão `update` sem `diff`. É uma estimativa: o `tool_use` chega antes de a ferramenta rodar (e antes da aprovação), e o arquivo pode aparecer nesse meio-tempo. O caminho relativo já era resolvido contra o `cwd` do agente (o `SessionInput.cwd` que o motor resolve), não contra a pasta do processo; a revisão apontou a dúvida, e o código só ganhou o comentário. `PowerShell` também vira `command`: é a ferramenta de shell do Claude no Windows.
- **Avisos.** Além de `compaction` e `model_rerouted`, a notificação `warning` do Codex vira `notice` de nível `warning` sem código. Só dentro de um turno: fora dele não há a que ligar o item.
- **Servidor.** O código de fechamento é 4413. O teto é conferido **antes** de cada envio, para que um quadro grande sozinho (uma fotografia) não feche a conexão. Os quadros da fotografia ou da recuperação mandada por um `subscribe` não contam para o teto: depois deles o teto vale sobre o que eles acrescentaram à fila (o que já esperava antes continua contando), até a conexão esvaziar abaixo dele uma vez. Achado no teste: sem a exceção, um cliente que perdeu mais que o teto era fechado de novo a cada tentativa e nunca alcançava. Um `subscribe` numa conexão que já está acima do teto fecha a conexão com 4413 em vez de ganhar outra exceção (achado da revisão: a primeira versão renovava a exceção sobre a fila acumulada). **No Windows** o `bufferedAmount` quase não cresce para um cliente que parou de ler: o loopback aceitou mais de 40 MiB sem que o servidor visse nada na fila, que só cresce durante uma rajada de escritas na mesma volta do laço. Na prática o teto pega rajadas, não um cliente parado há muito tempo; o fechamento normal da conexão fica com o sistema. Por isso os testes desse ponto controlam o `bufferedAmount` (trocando o getter no protótipo do `WebSocket` do `ws`, só no teste). Depois de decidir fechar, a conexão não manda mais nada e deixa de ouvir o motor na hora, sem esperar o `close`. Os pedaços vão num quadro próprio, `DeltaFrame { stream: "deltas", item }`; `StreamFrame` não mudou.
- **Tipos.** `AdapterEvent` ganhou `reasoning`, `delta` e `notice`, `text.id`, `tool_use.detail` e `tool_result.exitCode`; `ItemRecord.event` exclui `session` e `delta`. Novos: `ToolDetail`, `FileChange`, `TodoStep`, `TokenUsage`, `TextDelta`; `TurnResult.usage`, `TurnRecord.usage`; capacidades `reasoning`, `streaming` e `usage`, verdadeiras nos dois adaptadores. `staticrelay/protocol` exporta os tipos novos e `DeltaFrame`.

*Verificado de verdade* (Claude haiku e Codex 0.175.0, com o motor da fonte, `engine.stop()` no fim e nenhum processo nosso sobrando):
- Claude: texto parcial com o mesmo id do bloco final, raciocínio (resumo) em pedaços e inteiro, `detail` `command` de um `Bash`, `usage` do turno, aviso de compactação no `/compact` e o turno do `/compact` sem `usage`.
- Codex: texto parcial (até 5 pedaços por bloco) com o mesmo id do item, `detail` `command` com `exitCode: 0`, `usage` por turno conferido contra o total da thread, um aviso só na compactação.
- Em nenhum dos dois um pedaço chegou depois do item do seu bloco.

*Não verificado de verdade:* raciocínio no Codex (o modelo não raciocinou nas tentativas, nem com `model_reasoning_summary: "detailed"`); `detail` de mudança de arquivo, busca na web, lista de tarefas, subagente e MCP com agentes reais (só nas CLIs falsas); `model/rerouted`; o fechamento por teto e o descarte de pedaços com um cliente real (testados com um cliente `ws` que para de ler o socket, e com o `bufferedAmount` controlado); o staticCore com os campos novos (a revisão compilou o cliente contra os tipos desta branch; aqui só os arquivos dele foram lidos). Depois da revisão não rodei agentes reais de novo: o id por bloco aberto se apoia na ordem vista na sonda de interrupção (`content_block_start` → `assistant` → `content_block_stop`), e a regra de tokens do Codex na leitura do código dele, sem uma retomada real.

*Correções da revisão (2026-12-12).* Uma revisão sobre `eb614da`. Cada achado foi reproduzido antes da correção (o teste novo falhou no código anterior) e tem teste: `subscribe` acima do teto renovava a exceção (servidor); bloco cortado por interrupção virava item (Claude); a contagem restaurada na retomada era cobrada do turno seguinte (Codex); o id do item podia não bater com o dos pedaços (Claude); o que o adaptador emitia ao fechar um turno abandonado era entregue e gravado (motor); um item descarregava os pedaços de todos os blocos (motor). E mais: a ordem entre pedaço e item agora é conferida numa lista só no teste do servidor, o teste de cadência usa temporizadores falsos, e as notas do staticCore foram corrigidas (ele importa os tipos do pacote).

*Correções da segunda revisão (2026-12-12),* sobre `0fde9e5`. Cada achado foi reproduzido antes da correção (o teste novo falhou no código anterior) e tem teste:
- *Codex cobrava a contagem restaurada na retomada* (marca 100, restaurado 130, gasto 20 gravava 50). Corrigido primeiro com "só conta com o turno aberto"; a terceira revisão trocou isso pela regra por `turnId` descrita em "Tokens no Codex". A CLI falsa manda a contagem restaurada depois de `thread/resume`, como o Codex 0.175.0, e `--no-replay` tira esse envio.
- *Descarga dos pedaços.* O temporizador copiava a fila e entregava tudo, mesmo quando o ouvinte de um pedaço interrompia o turno (e o adaptador fechava outro bloco na hora) ou parava o motor: saía `pedaço A → item B → pedaço B`, ou `B` depois da parada. Agora a descarga tira um bloco por vez e confere, logo antes de entregar, que o turno segue, que o motor não parou e que o item daquele `id` não saiu; um item que chega no meio da descarga tira os próprios pedaços antes de ser gravado.
- *Turno abandonado terminava como `completed`* se o `close()` do adaptador resolvesse `runTurn()` com sucesso: o resultado vencia o abandono no `Promise.race`. Já acontecia antes desta tarefa. Agora, decidido o abandono (parada, remoção, tempo-limite, fim do prazo da interrupção), o desfecho é o dele, qualquer que seja o que `runTurn()` devolva depois; um segundo abandono não troca o primeiro.
- *Marca de uma conversa descartada* ficava em memória para sempre. A primeira correção a apagava quando o agente abria outra thread; a terceira revisão trocou isso pelo limite de 64 threads.
- O teste de tokens de um turno interrompido esperava 50 ms; agora espera a contagem aparecer no status do agente.

Não verificado depois da segunda revisão: nada com agentes reais. A ordem da contagem restaurada vem do teste do próprio Codex, não de uma retomada real observada aqui.

*Correções da terceira revisão (2026-12-12),* sobre `b1981c7`. Os testes novos falham com o `src` de `b1981c7`.

1 e 2. **Falha de gravação é fatal** (decisão da coordenação). `commit` que lança marca o motor como parado, guarda o erro em `engine.failure` (`StateFailure`, com a causa) e agenda, para logo depois da operação em curso, o mesmo encerramento de `stop()`: fila descartada, turnos abandonados, processos e arquivo fechados; quem espera num `ask` ou num steer recebe o `StateFailure`, também quando o turno tinha resposta (ela não foi gravada). Daí em diante `commit` não grava nada (o que o encerramento tenta gravar é ignorado), e todo método recusa como depois de `stop()`, com a causa no texto. `stop()` passou a ser uma só: chamadas seguintes esperam a mesma. Opção nova `onFailure`, chamada quando o encerramento termina; o `strelay serve` a usa para fechar as conexões e sair com 1, e o `strelay run` mostra a causa pela rejeição do `ask`. Saiu o desfazer pontual do `commit` inicial (achado 6 da segunda revisão); ficou uma conferência antes de abrir o processo (um turno cujo início não gravou não sobe o CLI) e outra em `steer()` (o adaptador não recebe uma mensagem que não gravou). Testes em `test/state.test.ts` com um gatilho SQLite que aborta a gravação: no início do turno, no steer e num item no meio do turno; em todos, nada pendente, sessão fechada, `onFailure` chamado, métodos recusando, e a reabertura recupera (mensagem `dropped`, turno `interrupted`).
3. **Codex: a resposta ao `turn/steer` não confirma.** Só o item `userMessage` com o `clientId` do steer confirma. A resposta de sucesso só encerra o pedido; o steer espera o item, a recusa, o fim do turno (sem o item: não entregue, volta à fila) ou a morte do processo (incerto: entregue). CLI falsa: `steer-ack`. A verificação real anterior (o `turn/steer` aceito, seguido do `userMessage`) não muda com isso.
4. **`stop()` descartava pedaço já na fila de saída.** Os pedaços entram na fila de saída já retirados do acúmulo, sem conferência na entrega: o que está na fila quando `stop()` começa sai em ordem, pedaços inclusive; só o que ainda esperava os 50 ms se perde (o fim do turno limpa o acúmulo). A ordem pedaço-antes-do-item vem da fila: o item de um bloco só entra nela depois dos pedaços postados antes dele, e um item que chega com pedaços ainda acumulados os posta na frente. Dois testes da rodada anterior mudaram de expectativa por isso: com a parada, os pedaços já postados chegam (a "b" no primeiro, e ao segundo ouvinte no outro); com a interrupção, o segundo ouvinte também recebe o pedaço, antes do item.

Não verificado depois da terceira revisão: nada com agentes reais; a falha de gravação só com o gatilho SQLite, não com disco cheio ou arquivo travado de verdade; o `strelay serve` saindo com 1 (não há teste da CLI).

*Correções da terceira revisão (2026-12-12),* sobre `016f114`. Reproduzidas antes da correção (os testes novos falham no código anterior):
- *Tokens do Codex*: a contagem que o servidor manda antes da resposta a `turn/start` se perdia (dava 20/2 em vez de 120/12), e dois motores com o mesmo adaptador apagavam a referência um do outro. Regra nova em "Tokens no Codex"; saiu o que só servia à anterior (o id gravado na leitura da resposta, a soma no turno, o mapa de threads por agente). Testes: contagem antes da resposta, 100/130/+20, dois motores, mapa limitado, e os anteriores (thread nova, processo reaberto, motor reiniciado com e sem reenvio, interrompido, compactação).
- *Pedaço depois do item com dois ouvintes*: a conferência era uma vez por bloco; o primeiro ouvinte podia interromper o turno (e o adaptador fechar o bloco) ou parar o motor, e o segundo ainda recebia o pedaço. Agora a conferência é feita antes de cada ouvinte.

Não verificado depois da terceira revisão: nada com agentes reais.

*Correções da quarta revisão (2026-12-12),* sobre `5c7eddc`. Reproduzidas antes da correção (os testes novos falham no código anterior):
- *Regressão no filtro de turnos.* A terceira rodada tirou a gravação do id do turno na leitura da resposta a `turn/start` por achar que só servia aos tokens; mas o filtro de eventos atrasados precisa dela. Com a resposta de B e o `turn/completed` de um turno que o Codex rodou sozinho (G, como num `/goal`) no mesmo bloco de saída, B terminava com a resposta de G e os tokens de G. Agora o id volta a ser gravado na leitura da resposta, e os eventos com `turnId` que chegam **antes** dela ficam guardados e são reprocessados assim que ela diz qual é o turno; os de outro turno caem no filtro. Assim um `turn/completed`, item ou pedaço de outro turno nunca encerra nem alimenta o turno corrente, nas duas ordens (testes `goal-before` e `goal-after`). O caminho do `/compact`, em que o id vem de `turn/started`, não mudou.
- *Contagens intercaladas cobravam a mais.* Regra final em "Tokens no Codex", com teste dos dois cenários (50/5 e 20/2) e uma propriedade: 200 sequências embaralhadas de contagens de três turnos, com repetições, em que a soma cobrada é sempre o crescimento do total.

Não verificado depois da quarta revisão: nada com agentes reais.

---

## 11. Anexos e imagens nas mensagens

**Problema.** Uma mensagem é só texto. O usuário não consegue mandar uma imagem ou um arquivo a um agente, e um cliente que quer isso tem de gravar o arquivo em algum lugar e escrever o caminho no texto, torcendo para o agente poder lê-lo.

**No T3** (commit c7c6075; levantamento em `notes/levantamento-t3.md`, seção 5). `ChatAttachment` (`packages/contracts/src/chatAttachment.ts`) é uma união de `image` (gif, jpeg, png, webp; até 10 MiB cada) e `file` (até 50 MiB), com limite de 100 anexos por envio. Os anexos ficam numa pasta do servidor, fora da árvore do projeto (regra de `docs/internals/03_providers.md`: nunca copiar um envio para dentro do projeto para contornar o sandbox ou as aprovações do provedor). No Claude, imagens e PDFs vão como blocos de conteúdo em base64 na mensagem `user`, com um orçamento por sessão (28 MiB e 100 páginas); os outros arquivos viram texto com o caminho. No Codex, imagens vão como item de entrada de imagem local, e arquivos como caminho no texto. Não copiamos: o upload em duas etapas com reivindicação (`AttachmentClaims`), anexos em respostas a perguntas, áudio, o orçamento por sessão persistido.

**A levantar nos CLIs antes de implementar** (anote aqui o que achar e em que versão).
- Claude Code, modo `stream-json`: uma mensagem `user` com bloco `image` (`source` em base64) e com bloco `document` (PDF); os limites que o CLI aplica; o que acontece com um tipo não aceito; se uma mensagem direcionada (`steer`) aceita blocos.
- Codex: os itens de entrada `localImage` e `image` de `UserInput` em `turn/start` e em `turn/steer` (os tipos gerados já mostram os dois); o que acontece com um caminho fora do sandbox; se há item para arquivo que não é imagem.

**O que fazer.**

*Guardar*
- `Attachment = { id, kind: 'image' | 'file', name, mimeType, size }`. O conteúdo fica num arquivo numa pasta de anexos do motor (`<workDir>/attachments/<id>`, com `workDir` sendo a pasta de rascunho do motor), nunca dentro da pasta de trabalho de um agente por decisão do motor.
- Entrada: `engine.addAttachment({ name, mimeType, data })` (`data` é um `Uint8Array`) devolve o `Attachment`. No servidor, `attachment.add { name, mimeType, data }` com `data` em base64 no quadro JSON. Limites, opções do motor com estes padrões: 10 MiB por imagem, 20 MiB por arquivo, 10 anexos por mensagem; o quadro WebSocket aceito cresce o necessário para caber um anexo no limite. Tipos de imagem aceitos: gif, jpeg, png e webp.
- Um anexo que nenhuma mensagem usou é apagado depois de uma hora, e na subida do motor. Um anexo usado vive enquanto a mensagem existir no estado; apagar conteúdo de anexos antigos fica fora do escopo.
- O `id` é gerado pelo motor (aleatório); o nome que o cliente dá é só rótulo: nunca vira caminho.

*Mandar*
- `message.send`, `engine.submit`, `engine.ask` e `engine.dispatch` (só mensagens do usuário) ganham `attachments?: string[]`, os ids. O registro da mensagem leva os `Attachment` (sem o conteúdo). Id desconhecido, de outro motor ou já apagado: a mensagem é recusada.
- `runTurn` e `steer` passam a receber os anexos junto do texto (acrescente um parâmetro ou um objeto; escolha o que muda menos a interface e documente em "Escrever um adaptador"). Capacidade nova `attachments: { images: boolean, files: boolean, steer: boolean }`.
- Claude: imagens como blocos `image` em base64; PDF como bloco `document`, se o CLI aceitar; os outros arquivos como caminho absoluto no texto, numa linha que o motor acrescenta.
- Codex: imagens como `localImage` com o caminho do arquivo de anexo; os outros arquivos como caminho no texto.
- Quando o adaptador não declara a capacidade para o tipo, ou para `steer`, a mensagem não é recusada: o anexo vai como caminho no texto, e uma mensagem direcionada com anexo que o adaptador não aceita no meio do turno vira fila. O registro da mensagem diz como cada anexo foi entregue (`inline` ou `path`).
- Um agente que roda em sandbox (Codex `readOnly` ou `workspaceWrite`, Claude fora de `full-access`) pode não conseguir ler um caminho fora da pasta de trabalho: é o comportamento certo. O motor não copia o anexo para dentro da pasta de trabalho nem muda permissão; o README diz isso.

*Ler*
- `engine.readAttachment(id)` e o comando `attachment.read { id }` (devolve base64), para um cliente mostrar o anexo de uma mensagem antiga.
- Mensagens entre agentes (`ask`, `send`, tarefas) continuam só texto.

*Contrato.* `MessageRecord.attachments`; comandos `attachment.add` e `attachment.read`; a capacidade nova. Versão 0.9.0 (a 0.8.0 é a da tarefa 15, em revisão). `PROTOCOL_VERSION` não sobe. Uma linha em "Pendências do staticCore".

**Fora do escopo.** Anexos em respostas a perguntas e em mensagens entre agentes; áudio; anexos produzidos pelo agente (imagens geradas); upload em pedaços; apagar anexos antigos; orçamento de anexos por conversa.

**Pronto quando.**
- `test/engine.test.ts` e `test/state.test.ts`, com adaptador falso: adicionar, limites (tamanho, quantidade, tipo), id desconhecido, anexo não usado apagado depois do prazo e na subida, anexo usado sobrevivendo a um reinício, o nome do cliente nunca usado como caminho (nomes com `..`, barras, caracteres reservados do Windows), entrega `inline` e `path` conforme a capacidade, mensagem direcionada com anexo virando fila.
- CLIs falsas e testes em `test/sessions.test.ts` e `test/codex.test.ts`: os blocos e itens enviados, imagem e arquivo, por turno novo e por `steer`.
- `test/server.test.ts`: `attachment.add`, `attachment.read`, `message.send` com anexos, o limite do quadro.
- Verificação com agentes reais (tarefas pequenas, `haiku`): nos dois CLIs, uma imagem pequena com uma palavra escrita é descrita certo. Diga o que foi e o que não foi conferido.
- `npm run typecheck`, `npm test` e `npm run build` passam.

**Feita em 2026-12-12.** Pacote em 0.9.0 (a 0.8.0 fica para a tarefa 15); `PROTOCOL_VERSION` continua 1 (só acréscimos: `MessageRecord.attachments`, os comandos `attachment.add` e `attachment.read`, `attachments` em `message.send`, a capacidade `attachments`); esquema continua na versão 1. Notas para as próximas tarefas:

*Levantado nos CLIs* (sondas com scripts fora do repositório, numa pasta temporária vazia; imagens PNG de uma palavra e um PDF de uma página gerados pelo próprio script):
- **Claude Code 2.1.346** (`-p --input-format stream-json`, `haiku`): uma mensagem `user` com `content: [{ type: "text" }, { type: "image", source: { type: "base64", media_type, data } }]` foi lida certo (ZEBRA); `{ type: "document", source: { type: "base64", media_type: "application/pdf", data } }` também (PAPAYA). Um bloco `image` com `media_type: "image/bmp"` e conteúdo PNG foi lido certo (o CLI ou a API olham o conteúdo). Um bloco `image/png` com bytes que não são imagem não falhou o turno: o modelo respondeu que não conseguia ver a imagem, e o turno seguinte do mesmo processo respondeu normalmente (a conversa não ficou estragada). Um PNG de 6,7 MB (ruído, 2600×2600) foi aceito sem erro. Uma mensagem com `uuid` e bloco de imagem escrita durante um `Bash sleep 8` entrou no turno como as de texto (`command_lifecycle` `queued`, depois `started`, e o `result` listou os dois `uuid`): a capacidade `steer` vale para blocos. Não levantado: o limite de tamanho ou de quantidade que o CLI ou a API aplicam (nada falhou até 6,7 MB), PDFs grandes, outros tipos em `document`.
- **Codex 0.175.0** (`app-server`, `gpt-6-luna`, esforço `low`, `sandbox: "read-only"`): `{ type: "localImage", path }` com o arquivo **fora** da pasta de trabalho foi lido certo (KIWI): quem lê é o servidor do Codex, não o agente, então o sandbox não conta. Sem extensão no nome do arquivo, também (ZEBRA). Um PDF como `localImage` e um caminho que não existe **não dão erro**: o item `userMessage` sai com o `localImage`, o turno termina `completed` e o modelo diz que não recebeu imagem. Por isso o motor confere o arquivo antes do turno. `turn/steer` com `localImage` foi aceito e confirmado pelo item `userMessage` com o `clientId`, e a resposta foi MANGO. Não há item de entrada para arquivo que não é imagem (os tipos de `UserInput` são `text`, `image` por URL, `localImage`, `audio`, `localAudio`, `skill` e `mention`): PDF e o resto vão como caminho.

*Decisões e o que divergiu da especificação*
- **Pasta por estado.** Os anexos ficam em `<workDir>/attachments/<id do estado>/`, não direto em `<workDir>/attachments/`. O id do estado (16 dígitos hexadecimais, aleatório) é gravado uma vez na tabela `meta` do arquivo de estado (`state_id`), dentro da transação de abertura; um estado em memória ganha um novo a cada motor. Motivo: a limpeza da subida apaga da pasta o que nenhuma mensagem usa, e a `workDir` é compartilhada por padrão (`.relay`): sem a pasta por estado, um motor com outro arquivo de estado (ou em memória) apagaria os anexos de outro. Um `state_id` que não tem esse formato (arquivo mexido à mão) é trocado por um novo, porque ele entra num caminho. **Não é migração:** é uma chave nova de `meta`, que um motor antigo ignora; nada que já estava gravado muda de forma. `MessageRecord.attachments` é um campo opcional novo, que a regra de "Versões" também dispensa de migração.
- **Nenhum registro de anexo.** O anexo não ganhou tipo de registro nem evento: um anexo usado está dentro do registro da mensagem (`attachments`, sem o conteúdo), e um não usado só existe na memória do motor e no disco. Na subida o motor monta a lista a partir das mensagens gravadas (só as que têm o arquivo) e apaga da pasta todo o resto: os não usados de antes do reinício e o que uma queda deixou pela metade. Assim não existe registro apontando para arquivo que não existe (a mensagem com um anexo cujo arquivo sumiu por fora é tratada abaixo), e um arquivo órfão dura no máximo até a subida seguinte. *(Revisto na revisão, item 1: o não usado passou a ter um registro interno, e a subida não apaga mais o que não conhece.)*
- **E/S síncrona.** `addAttachment` grava com `writeFileSync` (`flag: 'wx'`), `readAttachment` lê com `readFileSync`, e a conferência dos arquivos (`existsSync`) é síncrona, como o SQLite do motor. Assim nenhuma operação do motor espera o disco: não há continuação depois de um `await` que precise conferir de novo se o motor parou ou se o agente saiu, e o anexo é marcado como usado no mesmo passo síncrono em que a mensagem é criada (a limpeza de uma hora, num temporizador, nunca roda no meio). O custo é bloquear o laço alguns milissegundos para um arquivo de 20 MiB.
- **`files` é uma lista de tipos, não um booleano.** `capabilities.attachments` é `{ images?: boolean, files?: string[], steer?: boolean }`: o Claude recebe na mensagem só PDF entre os arquivos, e um booleano diria mais do que ele faz. Claude: `{ images: true, files: ["application/pdf"], steer: true }`; Codex: `{ images: true, files: [], steer: true }`.
- **Interface do adaptador.** `runTurn(prompt, onEvent, attachments?)` e `steer(texto, id, attachments?)`: um parâmetro opcional no fim, que muda menos do que um objeto. O adaptador recebe só os anexos que vão na própria mensagem (`TurnAttachment`, com o `path`); os outros o motor já escreveu no texto. Nada de anexo fica no adaptador: ele lê o arquivo na hora. Sem anexos na mensagem, o parâmetro nem vai (a chamada é a de antes).
- **Quem decide `inline` ou `path`:** o motor, pelo que o registro do agente declara na hora em que entrega: no começo do turno (gravado no mesmo `commit` que marca a mensagem `started`; *revisto na revisão, item 3: logo antes de entregar ao adaptador*), ou ao mandar o `steer` (guardado na mensagem a caminho e gravado só quando ela entra no turno; recusada, ela volta à fila sem `delivery`, e o começo do turno dela decide de novo). Um turno recusado pelo motor antes de abrir o processo (modo de plano sem plano, por exemplo) também fica com `delivery`, como fica `started`: é "como foi entregue ao turno".
- **A linha dos caminhos.** Vai logo depois do cabeçalho `[relay …]`, antes do texto (`[relay attachments] Files the user attached, to read from disk:`, uma linha `- "nome" (tipo, N bytes): caminho` por anexo, uma linha em branco). Assim o texto do usuário fica por último (as CLIs falsas, e o `got: <última linha>`, continuam lendo a ação pela última linha), o cabeçalho continua sendo a primeira linha, e nenhuma linha da lista abre a mensagem. O nome vai como JSON, então aspas e quebras não saem da linha. As instruções do agente ganharam uma linha sobre `[relay attachments]`.
- **Comando com anexos é recusado**, na entrega e na edição (`editMessage` para um texto que começa com `/` numa mensagem com anexos lança erro). Um comando vai ao CLI como está, sem o cabeçalho, e nada levaria os arquivos.
- **Conteúdo conferido.** `image/png`, `image/jpeg`, `image/gif`, `image/webp` e `application/pdf` têm o começo do arquivo conferido; outro `image/*` vira `kind: "file"` (vai como caminho). Não mudou o resultado das sondas (os CLIs não falham com imagem inválida), mas o agente receberia "uma imagem" que não vê.
- **Arquivo apagado por fora.** *(Revisto na revisão, itens 2 e 5: a conferência é "arquivo comum com o tamanho gravado", logo antes da entrega.)* O motor confere os arquivos dos anexos antes do turno (com `existsSync`) e falha o turno como `unknown`, `sessionReusable: true`, dizendo qual anexo sumiu, sem chamar o adaptador; o Codex ignoraria a imagem sem avisar. O `steer` de uma mensagem com anexo sumido vira fila, e o turno dela falha do mesmo jeito.
- **Nome.** Caracteres de controle e de formatação (quebras, `\u202E`) viram espaço, espaços se juntam, corta em 255; em branco é recusado. Nomes com `..`, barras, `CON`, `<>:"|?*` são guardados como vieram: nunca chegam a um caminho.
- **Uma mensagem pode reusar um anexo já usado** (o motor o conhece pela mensagem gravada). Um id repetido na mesma mensagem é recusado.
- **Servidor.** O quadro WebSocket aceito é `max(16 MiB, base64 do maior anexo + 64 KiB)`, ou `maxFrameBytes` (opção nova de `startServer`). O tamanho que o base64 dá é calculado pelo comprimento e conferido contra o maior limite **antes** de decodificar; o motor confere o limite do tipo. `attachment.read` não entra na lembrança dos `commandId` (a leitura não muda nada e o resultado leva o conteúdo inteiro, até 27 MiB em base64; 2000 deles em memória seria demais).
- **Defeito anterior achado no teste:** um quadro maior que `maxPayload` fazia o `ws` emitir `error` no socket, sem ouvinte, e o processo do servidor caía. O socket ganhou um ouvinte de `error` (o `close` 1009 vem em seguida). Também afeta quem mandava um quadro de mais de 16 MiB antes desta tarefa.
- **Correção por sessão.** O Codex que recusar `turn/start` com um texto que cite `localImage` põe `attachments: { images: false, files: [], steer: false }` no agente e falha aquela mensagem (`unknown`, explicando); as seguintes vão com caminhos. O texto da recusa é suposição (não há Codex sem `localImage` para conferir; só a CLI falsa com `--no-images`). No Claude não há o que detectar: nas sondas ele não recusou nada. Como nos modos, uma correção de anexos só tira.
- **Testes** num arquivo novo, `test/attachments.test.ts` (motor e estado), em vez de `test/engine.test.ts` e `test/state.test.ts`, para o merge com a tarefa 15 (que mexe muito em `engine.test.ts`) ser simples. A queda é simulada matando um processo filho (`test/fixtures/attach-crash.ts`). As CLIs falsas ganharam `--input-log=<arquivo>` (o que cada mensagem trouxe, com os blocos resumidos) e a do Codex, `--no-images`. Os dois testes de `state.test.ts` que comparavam a tabela `meta` inteira passaram a esperar também `state_id`.

*Verificado de verdade* (motor da fonte, `engine.stop()` no fim, pasta de trabalho e `workDir` temporárias, nenhum `claude.exe`, `codex.exe` ou `node.exe` nosso sobrando):
- Claude `haiku`: uma mensagem com um PNG (ZEBRA), um PDF (PAPAYA) e um `.txt` respondeu "ZEBRA PAPAYA WALRUS": imagem e PDF na mensagem (`delivery: inline`), o texto como caminho, lido com `Read` depois de uma aprovação (o arquivo está fora da pasta de trabalho, e o modo padrão do Claude pergunta). Uma imagem mandada por `steer` durante um `Bash sleep 8` entrou no turno (`steered`, item `message` depois da ferramenta) e a resposta foi MANGO. Gasto: US$ 0,006.
- Codex `gpt-6-luna`, `read-only`: a imagem na mensagem foi lida (ZEBRA) e a imagem por `steer` também (MANGO, item `message` no aceite do `userMessage`). O PDF e o `.txt` como caminhos, na mesma mensagem, ficaram sem leitura: o modelo respondeu UNREADABLE sem tentar (esforço `low`). Numa mensagem só com o `.txt`, ele leu o arquivo fora da pasta de trabalho com `Get-Content` no sandbox `read-only` e respondeu WALRUS.

*Não verificado de verdade:* o servidor (`attachment.add`, `attachment.read`, quadro grande) com um cliente real (só o cliente de teste); a recusa de `localImage` num Codex antigo; um Claude sem bloco `document`; o limite de tamanho dos CLIs; o staticCore (só os arquivos dele foram lidos); a limpeza de uma hora e a da subida com agentes reais (só testes, com relógio falso).

*Correções da revisão (2026-12-12),* sobre `276789d`. Cada achado foi reproduzido antes da correção: os testes novos (bloco "what the review of task 11 found" em `test/attachments.test.ts`, e os citados) falham com o `src` de `276789d`.

1. **A limpeza de uma cópia do estado apagava arquivos do original** (decisão da coordenação). A subida não apaga mais nada por "não conheço este arquivo". Um anexo adicionado e não usado tem um registro **pendente** no estado (`{ attachment, addedAt }`, tipo `pending_attachment`, chave o id), gravado por `commit` em `addAttachment` **antes** do arquivo (uma queda no meio deixa um registro cuja limpeza não acha arquivo, nunca um arquivo que nenhum registro conhece; se a gravação do arquivo falha, o registro sai). A mensagem que usa o anexo o tira dos pendentes no **mesmo** `commit` em que é gravada pela primeira vez (na fila ou a caminho de um `steer`). A subida apaga o arquivo e o registro dos pendentes cuja hora passou e retoma o prazo dos outros (o pendente sobrevive a um reinício dentro da hora); o temporizador apaga o arquivo e depois o registro (se o registro não sai, a subida seguinte tenta de novo). Um arquivo da pasta que nenhum registro deste estado conhece fica onde está. A pasta por `state_id` continua. **Registro interno, não do contrato:** o `Store` grava `pending_attachment` na mesma transação dos registros (`put(changes, ts, internal)`), sem evento, e ele não sai na fotografia nem na retomada por cursor (as listas de tipos do contrato não o têm), porque é um detalhe da limpeza: o cliente conhece um anexo pela resposta de `attachment.add` e pela mensagem. Sem migração: um tipo de registro novo é uma linha nova na tabela `records`, que o código antigo não lê (a 0.7.0 abre o arquivo e ignora as linhas desse tipo; a revisão conferiu que ela abre um arquivo com `state_id`). Limite que fica: a cópia conhece os pendentes que o original tinha na hora da cópia; se o original usar um deles depois, a cópia, ao subir depois da hora dele, apaga o arquivo. Só os anexos novos do original estão a salvo.
2. **Anexo apagado durante a espera pelo processo anterior chegava ao adaptador.** A conferência dos arquivos saiu do começo do turno e foi para logo antes de `runTurn`/`runCommand`, depois de abrir a sessão e de todas as esperas; no `steer` ela já rodava no mesmo passo síncrono da entrega. Teste com um adaptador cujo `exited` o teste controla e instruções trocadas (`setPeers`), que fazem o turno fechar a sessão e esperar.
3. **O primeiro turno usava uma capacidade que a sessão já tinha retirado.** A decisão `inline`/`path` é tomada no mesmo ponto do item 2, depois de a sessão abrir (com o que `onCapabilities` disse na abertura), e gravada num `commit` próprio da mensagem antes de chamar o adaptador. Um turno que falha antes disso deixa os anexos sem `delivery` (antes: com `delivery` mesmo sem entrega).
4. **O servidor decodificava a imagem antes do limite de imagem.** `engine.attachmentLimitFor(tipo)` (novo, público) normaliza o tipo e dá o limite dele; o servidor o aplica ao tamanho calculado pelo comprimento do base64, antes de decodificar. Um tipo que não é MIME é recusado ali também. O teste confere que nada foi decodificado.
5. **Arquivo alterado por fora.** `attachmentProblem`: o arquivo tem de ser comum (`isFile`) e ter o tamanho gravado. Vale ao mandar (`attachmentsFor`), logo antes da entrega e na leitura. `readAttachment` confere antes de abrir e de novo no que abriu (`fstat`), e lê exatamente o tamanho gravado (nunca mais). A carga da subida não confere mais a existência dos usados: a conferência é feita na hora de usar, com o erro claro. Mensagens de erro com o nome entre aspas e o que mudou (`is gone`, `is not a file`, `changed: it has N bytes, not M`).
6. **Sugestões.** O teste de `attachment.read` confere o conteúdo contra o enviado e prova que a leitura não é lembrada (com o arquivo apagado, o mesmo `commandId` lê de novo e falha); o do `steer` do Claude com anexo ilegível roda com um turno em andamento (`steer-wait`) e confere que o mesmo `steer` sem anexo é aceito; os testes novos apagam as pastas temporárias que criam (bancos, anexos, `input.jsonl`), depois de parar os motores. Os três testes antigos que esperavam a limpeza de todo não usado na subida passaram a esperar a regra nova (pendente vencido sai; dentro da hora fica).
7. **Anterior à tarefa: aceite de `steer` em duas gravações.** No evento `steered` de uma mensagem ainda a caminho, a mensagem (`started`, `steered`) e o item `message` agora vão num `commit` só: `takeIn` aceita registros a mais, e o turno ganhou `item(evento)`, que monta o registro do item (com o uso e o título da conversa) sem gravar; `note` usa ele. O caminho em que a mensagem já tinha sido aceita pela resposta do adaptador continua gravando o item sozinho (a mensagem já estava gravada). Teste com o gatilho SQLite que aborta a gravação de itens: antes, a mensagem ficava `started` e `steered` sem item; agora fica `queued`.

Não verificado de verdade depois da revisão: nada com agentes reais (as correções não tocam o protocolo dos CLIs).

*Correções da segunda revisão (2026-12-12),* sobre `5c3201b`. Os testes novos (bloco "what the second review of task 11 found" em `test/attachments.test.ts`, o arquivo novo `test/attachment-removal.test.ts` e o último teste de `test/server.test.ts`) falham com o `src` de `5c3201b` (conferido trocando só o `src`).

1. **A limpeza apagava de forma recursiva o que estivesse no caminho de um anexo.** Saiu a remoção recursiva com `force`. O motor só apaga o que ele criou, um arquivo comum: `removeAttachmentFile` olha o caminho com `lstat` e só chama `unlink` num arquivo comum; uma pasta ou um link no lugar fica como está, e só o registro pendente sai. Vale para todos os pontos que apagam anexo: a limpeza na subida, o temporizador de uma hora, a falha ao gravar e o `stop()` do estado em memória. Este último apaga só os arquivos que o motor registrou e depois a pasta com `rmdir`, que só sai se ficou vazia. A falha ao gravar também mudou: o arquivo é criado com `open(…, 'wx')` e só se ele foi criado o motor o apaga (um `wx` que falha porque algo já estava no caminho não apaga nada).
2. **Uma falha ao apagar descartava o registro.** Se o `unlink` falha por qualquer motivo que não seja "não existe", o registro pendente fica. Na subida e no temporizador, o anexo fica marcado `expired` em memória (não pode ir numa mensagem nem ser lido) e o motor tenta de novo a cada 10 minutos (`RETRY_REMOVAL_MS`, no registro de temporizadores, sem segurar o processo); se o motor para antes, a subida seguinte tenta. Numa gravação cortada cujo arquivo não pode ser apagado, o registro fica e a subida depois da hora o leva. Teste com `vi.mock('node:fs')`, como `test/cleanup-failure.test.ts`: um `unlinkSync` que falha com `EBUSY` (a revisão reproduziu com o arquivo aberto sem compartilhamento no Windows) e um `writeFileSync` que grava uma parte e falha com `ENOSPC`.
3. **Recusa que repetia o tipo MIME inteiro, guardada inteira no cache.** (a) `attachment.add` confere primeiro `name` (até 255 caracteres) e `mimeType` (até 127). As mensagens de erro do servidor e do motor que repetem um valor do cliente passam por `shown()` (`src/engine.ts`, exportada): entre aspas, cortado em 80 caracteres; números saem como são. Foram revistas: agente, adaptador, comando e método desconhecidos, ids de mensagem e de pedido, nome de agente inválido, modo, tipo MIME, conversa. O motivo gravado numa mensagem recusada (`reason`) também fica curto. (b) Como rede de segurança, o texto de toda recusa do servidor (`Refusal`) é cortado em 1000 caracteres, e é isso que a lembrança dos `commandId` guarda. **Teto dos pendentes:** opções novas `maxPending` (64) e `maxPendingBytes` (256 MiB); passado um deles, `addAttachment` recusa dizendo quantos ou quantos bytes há e o limite. Um anexo usado por uma mensagem deixa de contar.
4. **Sugestão.** Todo motor aberto em `test/attachments.test.ts` passa por `open()`, que o põe na lista de encerramento antes de qualquer asserção; um teste que falha não deixa mais motor aberto nem a pasta presa (`EPERM`).

---

## 12. Fila editável e mensagem no meio do turno

**Problema.** Uma mensagem que chega com o agente ocupado espera o turno acabar, e não há como mudar isso: o usuário não corrige o rumo de um turno em andamento, não edita nem retira o que está na fila, e depois de interromper um turno a fila segue sozinha, mesmo que a interrupção fosse justamente para parar tudo.

**No T3** (commit c7c6075; levantamento em `notes/levantamento-t3.md`, seção 3). `message.dispatch` leva um modo (`steer_active`, `restart_active`, `queue_after_active`, `start_immediately`) ou uma intenção (`auto`, `steer`, `restart`) que o servidor resolve pelas capacidades do provedor, e rebaixa para a fila em vários casos (`CommandPolicy.ts`, `Orchestrator.ts`): sem turno rodando, comando de barra, depois de Stop, pergunta pendente. Cada mensagem enfileirada é uma run `queued` que se pode editar, cancelar, reordenar e promover a steer. Depois de Stop a fila fica retida até o usuário soltar. Não copiamos: as três faixas de fila, o limite de modo de quem envia e a promoção com `steerWhenReadyRunId`.

**Levantado nos CLIs** (Claude Code 2.1.346 e Codex 0.175.0; sondas com `haiku` e `gpt-6-luna`).
- Claude: uma mensagem `user` escrita no stdin com o turno em andamento entra nesse turno, é lida depois da ferramenta que está rodando, e sai uma só linha `result`. Com `uuid` na mensagem saem linhas `command_lifecycle` (`queued`, `started`, `completed`) com `command_uuid` igual; com `--replay-user-messages` sai também o eco `isReplay: true` com o mesmo `uuid` quando o Claude consome a mensagem. `priority: "next"` não mudou nada em relação a só mandar o `uuid`. `priority: "now"` aborta a ferramenta em andamento e produz dois `result`: não usar.
- Codex: `turn/steer { threadId, expectedTurnId, clientUserMessageId, input }` responde `{ turnId }` e injeta um item `userMessage` com `clientId` igual ao `clientUserMessageId`. `expectedTurnId` errado ou turno já terminado dá erro -32600.
- Não verificado: mensagem escrita no instante em que o turno acaba, steer com aprovação pendente no Codex, mensagem durante a geração de texto no Claude.

**O que fazer.**

*Mensagem no meio do turno*
- `AgentSession.steer?(text)`: entrega o texto ao turno em andamento e resolve com `true` quando o CLI aceitou, `false` quando recusou ou não há turno. Nunca rejeita. Capacidade nova `steer`.
- Claude: mensagem `user` com `uuid`; aceito quando sai o `command_lifecycle` `queued` (ou o eco) com o mesmo id. Se o turno acabar antes de a mensagem ser consumida, o CLI a roda como turno seguinte: o adaptador tem de tratar esse turno como o da mensagem (devolver `false` para o motor enfileirar não serve, porque o CLI já a tem). Levante com uma sonda o que acontece nessa corrida e escolha o tratamento que nunca perde nem duplica a mensagem; anote aqui.
- Codex: `turn/steer` com o id do turno ativo; erro -32600 vira `false`.
- `message.send` e `engine.submit` ganham `mode?: 'queue' | 'steer' | 'auto' | 'interrupt'`. O padrão continua `queue`, que é o comportamento de hoje.
  - `steer`: entra no turno em andamento do destinatário. Vira fila, sem erro, quando: não há turno rodando; o adaptador não tem a capacidade; o texto é um comando de barra; o turno espera uma pergunta ou aprovação pendente; o turno em andamento é um comando do CLI (`/compact`); o adaptador devolveu `false`.
  - `auto`: `steer` se der, senão `queue`.
  - `interrupt`: interrompe o turno em andamento e põe a mensagem na frente da fila; sem turno, é `queue`.
- A mensagem que entrou num turno fica com `status: 'started'`, `turn` igual ao turno em que entrou e `steered: true`. A resposta de `message.send` passa a dizer como foi entregue: `delivery: 'started' | 'queued' | 'steered'`. Quem espera a resposta de uma mensagem direcionada recebe o texto final do turno em que ela entrou.
- Só mensagens do usuário podem ser direcionadas. `ask` e `send` entre agentes continuam em fila.
- O item que registra a mensagem no turno: a mensagem direcionada aparece na ordem certa entre os itens do turno (um item `message` com o id da mensagem, ou outra forma que você escolher e documentar), para o cliente mostrar onde ela entrou.

*Fila editável*
- `MessageRecord` ganha `order`, a posição na fila do destinatário, e o estado `cancelled`.
- Comandos novos, todos só para mensagens `queued`; fora disso, erro `already_settled`:
  - `message.edit { messageId, text }`: só mensagens do usuário.
  - `message.cancel { messageId }`: qualquer mensagem na fila. Se era um `ask` de outro agente, quem esperava recebe a explicação de que o usuário cancelou, como recebe hoje na interrupção.
  - `message.move { messageId, before }`: `before` é o id da mensagem que fica logo depois, ou `null` para o fim da fila.
- Métodos equivalentes no `Engine`.

*Fila retida*
- `turn.interrupt` e `engine.interrupt` ganham `hold?: boolean`. Com `hold`, o agente fica com `held: true` no registro e não começa a próxima mensagem da fila.
- Solta com `agent.resume { name }` (`engine.resume`) ou quando chega uma mensagem nova do usuário para o agente. Mensagem de outro agente não solta.
- Uma falha de turno não retém a fila (comportamento de hoje).

*CLI.* `strelay run` não muda, salvo mostrar a mensagem direcionada e o estado retido se aparecerem.

*Documentação.* `README.md` (conceitos, comandos do servidor, API, "Escrever um adaptador") e as notas aqui. Versão 0.5.0. `PROTOCOL_VERSION` não sobe. Uma linha em "Pendências do staticCore".

**Fora do escopo.** Direcionar mensagem de agente para agente (a tarefa 15 decide, por causa do despertar de tarefas); anexos na mensagem direcionada (tarefa 11); reiniciar o turno do zero com o mesmo contexto.

**Pronto quando.**
- `test/engine.test.ts`, com adaptador falso: `steer` com turno rodando entra no turno e a resposta é a do turno; cada caso de rebaixamento vira fila; `auto`; `interrupt` põe a mensagem na frente; `edit`, `cancel` e `move` na fila, e o erro fora dela; cancelar um `ask` avisa quem esperava; `hold` retém, `resume` e mensagem do usuário soltam, mensagem de agente não solta; nada disso quebra a recuperação depois de uma queda (`test/state.test.ts`: mensagem `queued` com `order`, agente `held`).
- CLIs falsas e testes em `test/sessions.test.ts` e `test/codex.test.ts`: steer aceito, steer recusado, steer com o turno acabando.
- `test/server.test.ts`: os comandos novos e o `delivery` na resposta.
- Verificação com agentes reais (tarefas pequenas, `haiku`): uma mensagem direcionada muda o que o agente faz no mesmo turno, nos dois CLIs. Diga o que foi e o que não foi conferido.
- `npm run typecheck`, `npm test` e `npm run build` passam.

**Feita em 2026-12-12.** Pacote em 0.5.0, `PROTOCOL_VERSION` continua 1 (só acréscimos), esquema sem migração (`order`, `steered`, `held` e o estado `cancelled` são campos ou valores novos; o item `message` é uma variante nova de `ItemRecord.event`). Notas para as próximas tarefas:

*Levantado no Claude Code 2.1.346* (sondas novas com `haiku`, em `-p --input-format stream-json --output-format stream-json --verbose`; scripts fora do repositório):
- **A corrida.** Uma mensagem escrita enquanto o modelo escreve a resposta final (no início do bloco de texto, no `message_stop` ou logo depois do `result`) não entra no turno: sai `command_lifecycle` `queued` dela, o `result` do turno (que **não** a lista em `user_message_uuids`), o `completed` da primeira, o `started` dela, uma linha `init` nova e um segundo `result` com `user_message_uuids: [ela]` e `result_index: 1`. O CLI a roda como um turno dele, sem perder nem repetir. `queued_turn_count` veio 0 nos dois `result`, mesmo com a mensagem na fila: não serve de sinal.
- **`result` diz quais mensagens respondeu**: `user_message_uuid` e `user_message_uuids` (a lista inclui as que entraram no meio do turno). Num `result` de erro de interrupção a lista traz o `uuid` do turno.
- **Interrupção com mensagem na fila.** O `interrupt` comum **não** descarta a mensagem que ainda não foi lida: a resposta é `{ still_queued: [uuid] }` e, depois do `result` interrompido, o CLI a roda como turno seguinte. Com `request: { subtype: "interrupt", cancel_queued: true }` sai `command_lifecycle` `cancelled` dela, a resposta é `{ still_queued: [], cancelled: [uuid] }` e nada roda depois. Achado por busca no binário (`cancel_queued`, `interrupt_cancel_queued_v1`) e confirmado na sonda.
- **A linha `init` anuncia `capabilities`**, uma lista de textos: `interrupt_receipt_v1`, `interrupt_cancel_queued_v1`, `interrupt_send_now_v1`, `interrupt_requeue_taken_v1`, `msg_lifecycle_v1`, `request_marker_lists_v1` e outras. O adaptador só aceita `steer` num processo cuja `init` trouxe `msg_lifecycle_v1` e `interrupt_cancel_queued_v1`.

*Decisões e o que divergiu da especificação*
- **Corrida no Claude: o turno continua.** Se o `result` chega com uma mensagem direcionada ainda não lida (nem `started` nem listada em `user_message_uuids` de um `result`, nem `cancelled`), o adaptador não encerra o turno: guarda esse resultado, soma custo e tokens, e espera o próximo `result`. O turno do motor é um só, com a resposta do último `result` e o gasto das partes. Assim a mensagem nunca se perde (o CLI a tem e roda) nem se repete (o motor não a põe na fila). A especificação pedia escolher o tratamento; este foi o único que não depende de o CLI avisar a corrida antes.
- **Quando o `steer` do Claude resolve `true`:** no `command_lifecycle` `queued` (ou depois), como a especificação dizia. Não usamos `--replay-user-messages`: o eco chega só quando o CLI lê a mensagem, o que pode ser depois do fim de uma ferramenta longa. *(Revisto na revisão, veja abaixo: `started` não resolve a mensagem.)*
- **Interrupção no Claude sempre com `cancel_queued`.** Assim uma mensagem direcionada que o agente não leu termina com o turno, em vez de rodar sozinha depois. Uma recusa `cancel` de aprovação encerra o turno pela própria CLI (sem `cancel_queued`); se sobrou mensagem na fila, o adaptador manda a interrupção com `cancel_queued` ao ver o `result`. Esse caminho só foi pensado, não testado (nem na CLI falsa, que roda a fila na hora, nem no CLI real).
- **Codex:** `turn/steer` só com o id do turno conhecido (respondido o `turn/start`); antes disso, ou num `/compact`, o `steer` devolve `false`. *(Revisto na revisão: a confirmação é o item `userMessage`; veja abaixo.)*
- **Contrato do `steer`:** *(revisto na revisão; veja abaixo.)* O motor espera as respostas pendentes antes de fechar o turno, então um `true` sempre chega com o turno ainda aberto, salvo num turno abandonado.
- **Mensagem a caminho.** Enquanto o adaptador não responde, a mensagem é gravada `queued`, com `order`, no seu lugar da fila, e não pode ser editada, cancelada, movida nem começar (`already_settled`). Aceita, vira `started` com `steered: true` e `turn`; recusada, fica na fila. *(O que acontece num turno abandonado foi revisto: veja abaixo.)*
- **Onde a mensagem entrou:** um item `{ type: "message", messageId, text }`. `ItemRecord.event` passou a ser `ItemEvent`, que inclui essa variante. *(Quem decide a posição passou a ser o adaptador: veja abaixo.)*
- **Rebaixamentos de `steer` para a fila:** os da especificação, mais "o turno já foi mandado parar" e "o adaptador já deu o resultado". `auto` é igual a `steer` (a especificação descreve os dois com o mesmo efeito, já que `steer` também cai na fila sem erro).
- **API.** `submit(para, texto, tipo?, modo?)` continua síncrono e devolve o registro na hora (uma mensagem em `steer` pode estar a caminho). Novo `dispatch(para, texto, { kind?, mode? })`, que resolve com `{ message, delivery }`; o servidor usa ele, e por isso `message.send` responde depois de o adaptador decidir. `ask(de, para, texto, modo?)`: o modo vale para mensagens do usuário, e quem espera uma mensagem direcionada recebe a resposta do turno em que ela entrou (ou a falha dele). O servidor passou a aceitar comandos que terminam depois (só `message.send`), lembrando o resultado pelo `commandId` desde o início.
- **`order`** é uma chave de ordenação por fila, não a posição: nova mensagem fica com a maior + 1; `interrupt` dá a menor − 1; `move` usa o meio entre as vizinhas e, quando não há mais espaço entre elas, renumera a fila inteira (num `commit` só).
- **`message.move`/`cancel`/`edit`:** fora da fila, `false` no motor e `already_settled` no servidor; `edit` de mensagem de agente e `before` fora da mesma fila lançam erro (`rejected`).
- **`hold`** só marca agentes cujo turno foi mandado parar. Uma mensagem do usuário (por `submit`, `dispatch`, `ask` ou `send`) solta antes de entrar na fila, então a fila retida roda antes dela. Na recuperação depois de uma queda, `held` é limpo (a fila foi descartada).
- **`updateAgent` e `resetSession`** passaram a olhar `record.busy` em vez do estado interno: o `ask` do usuário agora resolve um passo antes, e o estado interno só é limpo depois que quem esperava já recebeu a resposta.
- **CLI:** `strelay run` mostra a mensagem direcionada, a cancelada e a fila retida em uma linha.

*Verificado de verdade* (Claude Code 2.1.346 com `haiku` e Codex 0.175.0 com esforço `low`, motor da fonte, `engine.stop()` no fim de cada script e nenhum `claude.exe`, `codex.exe` ou `node.exe` nosso sobrando):
- Nos dois: com um `Start-Sleep 8` rodando, "CHANGE OF PLAN … reply OMEGA instead of ALPHA" entrou como `steered`, o turno respondeu OMEGA e foi um turno só.
- Nos dois: mensagem mandada no primeiro pedaço de texto da resposta ("ALPHA") entrou como `steered` e o turno terminou com BETA. No Claude, o custo do turno (US$ 0,0052, duas chamadas ao modelo sem ferramenta) indica que foi o caminho da corrida, com dois `result`; o adaptador não registra isso, então é inferência. No Codex o `turn/steer` foi aceito (o turno ainda estava ativo): a recusa por turno encerrado só foi testada na CLI falsa.
- Nos dois: mensagem aceita e o turno interrompido logo depois: turno `interrupted`, a mensagem recebeu a interrupção, nada rodou nos 15 s seguintes e o turno seguinte (GAMMA) respondeu normalmente no mesmo processo.

*Não verificado de verdade:* fila editável, `hold` e `resume` (só lógica do motor, sem CLI); `interrupt` como modo de envio; steer com aprovação pendente (o motor rebaixa antes de chegar ao CLI); a recusa `cancel` de aprovação com mensagem direcionada na fila do Claude; um CLI do Claude sem `msg_lifecycle_v1` (só a CLI falsa com `--no-lifecycle`); o servidor e o staticCore com os comandos novos (só o cliente de teste).

*Correções da revisão (2026-12-12),* sobre `bff2803`. Treze achados; cada um tem teste, e todos os testes novos falham com o `src` de `bff2803`, menos o do item 11 (só documentação, por decisão). Nos itens 5, 6 e 9 a CLI falsa teve de reproduzir o cenário do revisor com mais exatidão (sem a linha `started`; morte antes do `queued`; recebimento, confirmação e resposta numa escrita só).

1. **Claude: a resposta de um steer ia para a próxima mensagem.** `started` marcava a mensagem como resolvida antes do `result` que a responde. Agora `started` só a dá como lida (e marca o ponto do item); resolvida fica com o `result` que a lista, com `completed` ou com `cancelled`. O turno não fecha antes. CLI falsa: `steer-started`.
2. **Codex: o mesmo texto podia rodar duas vezes.** O item `userMessage` com o `clientId` do steer é a confirmação: visto ele, o steer foi entregue, venha a resposta antes, depois ou nunca. O registro do steer passou do turno para a sessão, porque a resposta pode chegar depois de `turn/completed`; sai quando o pedido é respondido e o turno já acabou. CLI falsa: `steer-late`.
3. **`stop()` reentrante ao soltar uma fila retida.** `deliver` e `send` do usuário conferem, depois do `commit` da liberação, se o motor parou ou o agente saiu, e recusam a mensagem (antes de gravá-la). `interrupt` também não pede parada a um turno que a parada do motor já encerrou.
4. **Claude: uma interrupção virava sucesso.** Decisão seguida: num turno estendido, a primeira parte interrompida ou com erro decide o desfecho; um `result` posterior só soma custo e tokens. A recusa `cancel` de aprovação não tem campo para `cancel_queued` no protocolo (é um `control_response` de permissão); a interrupção com `cancel_queued` continua saindo ao ver o `result`, e o `result` extra é descartável. A CLI falsa deixou de mandar `result` a uma interrupção sem turno, como o CLI real. CLI falsa: `steer-go`.
5. **Claude: turno que já respondeu esperava o tempo-limite.** Lê `user_message_uuid` além de `user_message_uuids`, e reavalia o fechamento a cada evento que muda o estado de um steer (`started`, `completed`, `cancelled`, `result`). CLI falsa: `--result-uuids=singular|none` e `--quiet-start`.
6. **Entrega incerta virava reenvio.** Decisão seguida, nos dois adaptadores e no motor: escrito o texto, sem confirmação nem recusa, e o processo morre ou a sessão fecha: `steer` resolve `true`. No Codex, falha de transporte (`RequestFailure`: processo morto, pedido sem resposta) vale `true`; erro do servidor (-32600) vale `false`. No motor, um steer ainda sem resposta quando o turno é abandonado fica direcionado àquele turno (`started`, `steered`) e recebe o desfecho dele; a parada e a remoção não o descartam com a fila. `dispatch` resolve então com `steered`. CLIs falsas: `steer-die`.
7. **Um `commandId` em execução saía do cache.** Só comandos concluídos são esquecidos; um `message.send` pendente fica, e ao terminar passa a contar como concluído no seu lugar da ordem.
8. **O turno era publicado antes de poder ser interrompido.** `agent.current` existe antes do `commit` que anuncia o turno; uma interrupção (com ou sem `hold`) ou uma parada pedida por um ouvinte desse `commit` faz o turno nem chegar ao adaptador. E `interrupting` é marcado antes do `commit` do `held` (e da mensagem em modo `interrupt`), então um steer reentrante vai para a fila.
9. **O item `message` aparecia depois da resposta.** Decisão seguida: `steer(texto, id)` recebe um id opaco (o id da mensagem, em texto), e o adaptador emite `{ type: "steered", id }` onde o CLI consumiu a mensagem (Claude: `started`, ou o `result`/`completed` que a responde se não houve `started`; Codex: o item `userMessage`). O motor grava o item ao receber esse evento, uma vez por mensagem, e também dá a mensagem como aceita ali se a promessa ainda não resolveu. Sem o evento, não há item. Teste com recebimento, confirmação e resposta numa escrita só, nos dois.
10. **Custo e tokens sumiam.** O Claude soma o que as partes informaram também quando o turno termina por morte do processo ou por `close()`; o `close()` agora encerra o turno na hora com esse gasto. O motor, num turno abandonado, usa o desfecho do abandono com o `costUsd` e o `usage` do que `runTurn` devolveu (o `close()` do adaptador resolve antes de o motor fechar o turno).
11. **`idle()` com fila retida.** Decisão: comportamento certo, agora escrito no método e no README; teste novo.
12. **`steer: true` declarado sem os sinais.** `SessionInput.onCapabilities?(parcial)`; o motor regrava `capabilities` no registro do agente (ignorado depois de `stop()` ou da remoção). O Claude chama `{ steer: <tem os dois sinais> }` a cada linha `init`. O `auth` continua com a declaração estática.
13. **README.** Corrigido conforme o item 6, e `delivery` descrito como o estado no momento da resposta, não o destino final.

Verificado de novo com agentes reais depois da revisão (mesmos scripts, `engine.stop()` no fim, nenhum processo nosso sobrando): no Claude, steer durante um `Start-Sleep` (o item `message` agora aparece quando o agente leu a mensagem, depois da ferramenta, e não no aceite) e a corrida no primeiro pedaço da resposta (um turno só, BETA); no Codex, steer durante o comando (item no aceite do `userMessage`, OMEGA). Não verificado de verdade: a parte que falha decidir o desfecho, a morte do processo com steer pendente e o `steer-late` do Codex (só nas CLIs falsas).

*Correções da segunda revisão (2026-12-12),* sobre `d5fb340`. Todos os testes novos falham com o `src` de `d5fb340` (o do caso 1 como `TypeError` não tratado, que derruba a execução).

- **A. Os ouvintes nunca rodam dentro de uma operação do motor** (decisão da coordenação). `commit` grava na hora e põe os eventos numa fila de saída, entregue em ordem de `seq` por `queueMicrotask` quando a pilha síncrona termina, um dreno por vez; os pedaços de texto vão na mesma fila, então continuam antes do item do seu bloco. Cada pedaço é tirado de `gathered` só quando sai, um bloco por vez: um item que chega antes (um ouvinte fez o adaptador fechar o bloco) leva os próprios pedaços, como antes. `stop()` entrega o que esperava e depois silencia; um ouvinte removido não recebe o que ainda estava na fila. O servidor já filtrava por `seq` o que chega depois da fotografia; ganhou um teste com o motor gravando durante o `subscribe`.
  - Saíram as defesas que só existiam para o aviso síncrono: a conferência depois da liberação de `held` em `deliver` e `send`, a reconferência depois do `commit` da mensagem a caminho em `steer()`, a conferência depois do `commit` de `held` em `interrupt` e a do `over` depois de entregar pedaços. Ficaram: o turno registrado em `agent.current` antes do `commit` que o anuncia, `interrupting` marcado antes de publicar `held`, e as conferências depois de passos assíncronos.
  - Conferências depois de passos assíncronos: depois de abrir a sessão, um turno abandonado ou de agente que saiu fecha a sessão aberta e não chega a `runTurn`, e um turno interrompido não roda. Um steer recusado depois de `stop()` ou da remoção é descartado (`dropped`) e quem esperava recebe a rejeição, em vez de ficar numa fila que ninguém mais drena.
  - Os quatro casos: (1) a linha do Claude guarda o turno a que pertence do começo ao fim, e o ouvinte já não roda dentro dela; (2) com `onCapabilities` síncrono na abertura, o ouvinte roda depois e a parada ou a interrupção com `hold` encerram o turno e fecham a sessão; (4) acima; (8) o item `message` é gravado junto com a aceitação, antes de qualquer ouvinte.
  - Teste geral: um ouvinte que chama `stop()`, `interrupt({ hold })` ou `removeAgent()` em cada evento de cada tipo (`agent`, `message`, `turn`, `request`, `item`, `commands`) não deixa `ask` pendente, turno sem fim nem sessão aberta; com a CLI falsa do Claude, as três ações no primeiro bloco de uma linha de dois blocos.
  - Testes existentes que mudaram por causa de A: cinco. Três só passaram a esperar a entrega antes de conferir (`handedOut()`): a cadência dos pedaços e duas da fila editável. Dois mudaram de sentido porque um ouvinte já não age antes de o motor terminar a operação: em "listeners that act on the queue", o ouvinte que via a mensagem a caminho já a encontra com o adaptador, então ela entra no turno (e o `cancel` continua recusado); em "a turn can be stopped as soon as listeners hear of it", o ouvinte do início do turno o encontra já com o adaptador, que recebe a interrupção, em vez de o turno nem chegar a ele.
- **B3. Codex: steer confirmado matava o turno seguinte.** O pedido ganhou `forget` (cancela o prazo e o registro de espera). O steer é resolvido uma vez: confirmado pelo `userMessage`, respondido, recusado, ou no fim do turno; então o pedido é esquecido. O registro do steer sai quando o `userMessage` chega ou o turno termina. Um turno que termina por `turn/completed` sem o `userMessage` dá `false` (não recebeu); um que termina pela morte do processo dá `true` (incerto). CLI falsa: `steer-silent`.
- **B5. "Entrega incerta" com certeza de não entrega.** `openJsonl().write` devolve `false` com o stdin já fechado e aceita um callback para a falha que vem depois (pipe rompido). Nos dois adaptadores, falha ao escrever o steer é `false`; no Codex, `NotWritten` (uma `RequestFailure`) separa isso da falha de transporte incerta. Caso (b): com A, a recusa chega ao motor antes de o ouvinte parar o motor, e a mensagem termina `dropped`, não `steered` (CLI falsa: `steer-refuse-note`). Teste da escrita falha em `test/write-failure.test.ts`, com `openJsonl` envolvido por `vi.mock`: no Windows um processo filho que fecha o próprio stdin deixa o pipe gravável, e um que sai é visto como morto antes, então a falha não se reproduz com um CLI falso de verdade.
- **B6. Falha no `commit` inicial.** Se o `commit` que anuncia o turno lança, o turno é desfeito em memória (`agent.current`, temporizador, registros da mensagem e do agente) e o `ask` é rejeitado com a causa; nenhuma rejeição fica solta.
- **B7. Claude: a morte da continuação apagava a primeira falha.** A morte do processo e o `close()` encerram o turno com a primeira parte que falhou ou foi interrompida (inclusive a classe), somando custo e tokens. CLI falsa: `steer-401`.

Não verificado depois da segunda revisão: nada com agentes reais (a mudança de A não toca os protocolos dos CLIs).

---

## 13. Modos de execução e de interação unificados

**Problema.** O que um agente pode fazer sem perguntar é configurado nos termos de cada CLI: `permissionMode` no Claude, `sandbox` e `approvalPolicy` no Codex. Um cliente que quer oferecer "pedir aprovação" ou "acesso total" precisa conhecer os dois. O modo de plano só existe no Claude. E o que o usuário aceitou "nesta sessão" se perde quando o motor reinicia.

**No T3** (commit c7c6075; levantamento em `notes/levantamento-t3.md`, seção 6). Dois eixos independentes por thread: `runtimeMode` (`approval-required` < `auto-accept-edits` < `auto` < `full-access`, em `packages/contracts/src/providerPolicy.ts`) e `interactionMode` (`default` ou `plan`). Cada adaptador traduz para o seu CLI (`ClaudeAdapterV2.ts` ~4181-4300, `CodexAdapterV2.ts` ~888-1110) e declara os modos que garante; a regra de `docs/internals/03_providers.md` é nunca imitar um modo que o CLI não tem respondendo aprovações por ele: o modo pedido e não oferecido cai para o mais restrito. A troca vale a partir do turno seguinte. Não copiamos: teto administrativo, limite de modo de quem envia, decisão `acceptAlways`, `responseCapability`.

**Levantado nos CLIs** (Claude Code 2.1.346 e Codex 0.175.0; `sondas/achados.md`, itens 3 a 5).
- Claude: `--permission-mode` aceita `default` (igual a `manual`), `acceptEdits`, `auto`, `bypassPermissions`, `dontAsk` e `plan`. Com um `Write` e um `mkdir`: `manual` perguntou os dois; `plan` perguntou `ExitPlanMode` e depois os dois; `acceptEdits`, `auto` e `bypassPermissions` não perguntaram nada; `dontAsk` nega sozinho. `set_permission_mode` aceita os mesmos valores com a sessão aberta, mas `bypassPermissions` só se o processo subiu com `--allow-dangerously-skip-permissions`. O que o `auto` barra não foi levantado.
- Codex: `approvalPolicy` aceita `untrusted`, `on-request` e `never` (`granular` só com `experimentalApi`); `sandboxPolicy` em `turn/start` aceita os tipos `readOnly`, `workspaceWrite`, `dangerFullAccess` e `externalSandbox`. Trocar a política a cada `turn/start` vale no turno seguinte. Modo de plano: `turn/start` com `collaborationMode.mode: "plan"`, só com `capabilities.experimentalApi: true` no `initialize`; o turno não executa nada, emite `item/plan/delta` e fecha com um item `plan` em markdown; o modo fica até um `turn/start` com `mode: "default"`.

**O que fazer.**

*Os dois eixos*
- `RunMode = 'approval-required' | 'auto-accept-edits' | 'auto' | 'full-access'` e `InteractionMode = 'default' | 'plan'` em `src/types.ts`. O agente ganha `mode?` e `interaction?` na criação (`AgentSpec`, `AgentDefinition`, config da CLI), no registro e em `agent.update` / `engine.updateAgent`.
- Sem `mode`, vale o de hoje: as opções do adaptador (`permissionMode`, `sandbox`, `approvalPolicy`) decidem. Com `mode`, ele decide e essas opções são ignoradas; documente a precedência.
- Capacidade nova `modes: RunMode[]`: os modos que o adaptador garante. Modo pedido e não oferecido cai para `approval-required`. O registro guarda o que foi pedido; `status.mode` diz o que está valendo (e `status.interaction`), ao lado do `status.permissionMode` que já existe nos termos do CLI.
- A troca vale a partir do próximo turno, pelo mesmo caminho de `updateAgent` de hoje (fecha o processo e o seguinte retoma a conversa); no meio de um turno continua recusada.

*Tradução.* Confira cada linha nos CLIs antes de implementar e corrija a tabela aqui se algo não bater.

| Modo | Claude | Codex |
|---|---|---|
| `approval-required` | `default` | `untrusted` + `readOnly` |
| `auto-accept-edits` | `acceptEdits` | `on-request` + `workspaceWrite` |
| `auto` | `auto` | `on-request` + `workspaceWrite` com o revisor automático, se a versão tiver (`approvalsReviewer`); senão não é oferecido |
| `full-access` | `bypassPermissions` (com `--allow-dangerously-skip-permissions`) | `never` + `dangerFullAccess` |
| `plan` (interação) | `plan` | `collaborationMode: plan` |

- Os modos que perguntam (`approval-required`, `auto-accept-edits`, `plan`) dependem de o host responder pedidos (`approvals: true`). Sem isso, o que seria perguntado é negado, como hoje; não mude o modo por baixo.
- As ferramentas do próprio motor (`ask`, `send`, `list_agents`) continuam pré-aprovadas em todos os modos.

*Modo de plano*
- Evento novo do adaptador, `plan { id?, text }`, que vira item: o plano proposto, em markdown. Pedaços parciais do plano saem como `delta` com `kind: 'plan'`.
- Claude: continua como hoje (o `ExitPlanMode` chega como aprovação, aceitar executa no mesmo turno), e o plano passa a sair também como item `plan`.
- Codex: com `interaction: 'plan'` o adaptador liga `experimentalApi` no `initialize` e manda `collaborationMode` em cada `turn/start` (os dois valores, para sair do plano de verdade). O item `plan` do Codex vira o evento `plan`. Não há pedido de aprovação: para executar, o cliente troca `interaction` para `default` e manda uma mensagem. A capacidade `planMode` do Codex passa a `true` se isso funcionar com o CLI real.
- Sair do plano no Claude por aprovação não muda o `interaction` gravado sozinho? Decida: ou o motor passa o agente para `default` ao aceitar o `ExitPlanMode`, ou o cliente troca. Escolha o que deixa o registro dizendo a verdade e anote.

*CLI e documentação.* `mode` e `interaction` no config de `strelay run` e `strelay serve`. `README.md`: uma seção "Modos" com a tabela, a precedência sobre as opções do adaptador e o que cada CLI garante. Versão 0.6.0. `PROTOCOL_VERSION` não sobe. Uma linha em "Pendências do staticCore".

**Fora do escopo.** Trocar de modo sem reabrir o processo (`set_permission_mode` ao vivo); teto de modo por servidor; decisão "aceitar sempre" que sobrevive à conversa; modo por mensagem; e *"aceito na sessão" persistido* (estava em "O que fazer"; tirado na quarta revisão). Em quatro rodadas de revisão, quase todos os defeitos de segurança vieram de gravar o aceito e limpá-lo em cada caminho; o ganho (não perguntar de novo depois de um reinício) não vale o risco de uma autorização valendo onde o usuário não a deu.

**Pronto quando.**
- Testes com as CLIs falsas: cada modo vira os argumentos ou parâmetros certos nos dois adaptadores; modo não oferecido cai para `approval-required` e `status.mode` diz isso; `agent.update` troca o modo mantendo a conversa; `mode` tem precedência sobre as opções do adaptador; plano no Codex emite pedaços e o item `plan`, e sai do plano ao voltar para `default`.
- `test/engine.test.ts` e `test/state.test.ts`: o aceito na sessão vale dentro do processo e da conversa, some com `resetSession` e com a troca de conversa, e um processo reaberto (ou o motor reiniciado) pergunta de novo.
- `test/server.test.ts`: `agent.add` e `agent.update` com `mode` e `interaction`; `auth` anuncia `modes`.
- Verificação com agentes reais (tarefas pequenas, `haiku`): nos dois CLIs, `approval-required` pergunta antes de escrever um arquivo e `auto-accept-edits` não; `full-access` não pergunta; plano no Codex produz o item e não escreve nada. Diga o que foi e o que não foi conferido, em especial o `auto`.
- `npm run typecheck`, `npm test` e `npm run build` passam.

**Feita em 2026-12-12.** Pacote em 0.6.0; `PROTOCOL_VERSION` continua 1; esquema continua na versão 1 (sem migração: `mode`, `interaction` e os campos novos de `status` são opcionais; o registro `allowed` das primeiras rodadas saiu na quarta revisão, e um que tenha ficado num arquivo é ignorado; antes era um tipo de registro novo na mesma tabela). Notas para as próximas tarefas:

*Conferido nos CLIs antes de implementar* (sondas em pasta temporária vazia; Claude Code 2.1.346 com `haiku`, Codex 0.175.0 com `gpt-6-luna` e esforço `low`). A tabela acima bateu; o que ela não dizia:
- **Codex `auto`.** `approvalsReviewer` está nos tipos estáveis da 0.175.0 (`ThreadStartParams`, `ThreadResumeParams`, `TurnStartParams`; valores `user`, `auto_review`, `guardian_subagent`). Com `on-request` + `workspaceWrite` + `auto_review`, um `curl` que pedia rede gerou `item/autoApprovalReview/started` e `.../completed` (`status: "approved"`, `riskLevel: "low"`) e nenhum pedido ao cliente. Por isso o `auto` do Codex é oferecido. Os tipos dizem que "contas elegíveis da OpenAI usam `auto_review` por padrão", então com `mode` os outros três modos mandam `approvalsReviewer: "user"` explícito (a resposta do `thread/start` desta conta ecoou `user`). As notificações do revisor não viram item (fora do escopo).
- **Codex `full-access`.** `never` + `dangerFullAccess`: criar arquivo e um `curl` à rede, nenhum pedido, os dois deram certo. Mantido `never` em vez do `granular` do T3 (que exige `experimentalApi` e só serve para deixar passar elicitações de MCP de terceiros, que com `never` são recusadas antes de chegar ao cliente; as ferramentas do motor já são pré-aprovadas por `default_tools_approval_mode`).
- **Claude `auto`.** Sobe com `permissionMode: "auto"` na linha `init`. Não perguntou um `Write`, um `mkdir` (sonda da coordenação) nem um `git push --force origin main` numa pasta que não é repositório (rodou e falhou por não ser repositório). O que o classificador barra, e se barra perguntando ou negando, não foi levantado: seria preciso uma ação arriscada de verdade.
- **Claude, saída do plano.** O `can_use_tool` do `ExitPlanMode` não traz `permission_suggestions` (traz `auto_mode_offered: true`). Aceito só com `updatedInput`, o CLI volta a `default` (linha `system`/`status` com `permissionMode: "default"`). Aceito com `updatedPermissions: [{ type: "setMode", mode: "acceptEdits", destination: "session" }]`, a linha de status diz `acceptEdits` e o `Write` seguinte não pergunta; o mesmo com `bypassPermissions` num processo subido com `--allow-dangerously-skip-permissions`.

*Decisões.*
- **Quem rebaixa.** O motor resolve os modos a cada sessão aberta (`modesFor`) e passa `SessionInput.mode` e `.interaction` já resolvidos: modo não declarado em `capabilities.modes` vira `approval-required`; adaptador sem `modes` não recebe modo (segue as opções; *revisto na revisão, item 6: lista vazia vale `approval-required`*); `interaction` só vai a quem declara `planMode`, porque um Codex sem modo de plano recusaria até o `collaborationMode: default`. Ao abrir a sessão o motor já grava em `status.mode` e `status.interaction` o que passou (o status de uma sessão anterior não vale para a nova); o adaptador corrige depois pelo que o CLI diz.
- **Sessão que descobre um modo ausente.** Claude: se a primeira informação do CLI (resposta ao `initialize` ou linha `init`) traz um modo de permissão diferente do pedido (fora do plano), o adaptador tira esse modo de `capabilities.modes` do agente, e `status.mode` passa ao que o CLI diz. Codex: um `turn/start` recusado com texto que cita `approvalsReviewer`/`auto_review` tira `auto`; um que cita `collaborationMode`/`experimentalApi` põe `planMode: false`. O turno recusado falha; o seguinte (depois de o processo reabrir) roda o mais restrito (*revisto na revisão, item 4: a própria sessão rebaixa*). Os textos de recusa são suposição: não há Codex sem esses campos para conferir.
- **`interaction` depois de um plano aprovado no Claude.** O registro passa a `default`, pelo adaptador: ao ver o CLI sair de `plan` durante um turno (linha de status), ele emite o evento novo `{ type: 'interaction', interaction }`, que não vira item; o motor troca `record.interaction` (se havia um) e `status.interaction`. Assim um processo reaberto depois não volta ao plano. A aceitação leva `setMode` para o modo do agente (o de `mode`, ou o `permissionMode` das opções que não seja `plan`); `default` não precisa.
- **`full-access` no Claude** sobe também com `--allow-dangerously-skip-permissions`, mesmo fora do plano: sem ela o `setMode` para `bypassPermissions` depois de um plano é recusado. O `--permission-mode bypassPermissions` na largada funciona sem ela.
- **Plano no Codex.** `experimentalApi` só quando o agente tem `interaction` (qualquer valor), por sessão: dois agentes no mesmo adaptador têm processos próprios. `collaborationMode.settings` repete o modelo e o esforço (o modelo vem da resposta a `thread/start`/`thread/resume`; sem modelo conhecido o campo não vai). O item `plan` vira o evento `plan` e também a resposta do turno (o turno de plano não tem `agentMessage`); `item/plan/delta` vira `delta` de `kind: "plan"`.
- **`interaction` sem `mode` no Claude.** `plan` sobe em `plan`; `default` sobe no `permissionMode` das opções, menos `plan`. Com `mode`, `permissionMode` das opções é ignorado.
- **Aceito na sessão.** Registro novo `allowed { agent, allowed: [{ tool, input }] }`, gravado por `commit` a cada `acceptForSession` nova, lido no `addAgent` só se o agente continua a mesma conversa (`sessionId` igual ao guardado). Apagado (registro com lista vazia) por `resetSession` e quando o adaptador informa outra conversa (`session` com id diferente de um que já havia: o `/clear` do Claude). Chave: ferramenta + JSON com as chaves dos objetos ordenadas. Ficam as 256 mais recentes. `Snapshot.allowed` é novo.
- **`addAgent` com outros modos** que os guardados apaga `status.mode`, `status.interaction` e `status.permissionMode` herdados; `updateAgent` com `mode` ou `interaction` faz o mesmo.
- **Sem host** (`approvals: false`), o Codex com `mode` mantém a política do modo (antes era sempre `never`): o que ele perguntaria é recusado pelo adaptador. Sem `mode`, como antes.
- Modo ou interação que não existe: `addAgent` e `updateAgent` lançam erro (`rejected` no servidor).

*Verificado de verdade, pelo motor* (`engine.stop()` no fim, pasta temporária vazia, nenhum `claude.exe`, `codex.exe` ou `node.exe` nosso sobrando):
- Codex 0.175.0: `approval-required` pediu aprovação (`shell`) e, aceita, criou o arquivo; `auto-accept-edits`, `auto` e `full-access` criaram sem perguntar; `interaction: plan` deu o item `plan` (9 pedaços) e não criou o arquivo; trocado para `default`, com o processo reaberto, "Carry out the plan now" criou o arquivo. Status com `mode`, `interaction` e `permissionMode` (`workspace-write, on-request, auto_review` no `auto`).
- Claude haiku: `approval-required` perguntou o `Write`; `auto-accept-edits`, `auto` e `full-access` não; com `full-access` + `plan`, o item `plan` saiu, só o `ExitPlanMode` foi perguntado, o arquivo foi criado no mesmo turno, o registro passou a `interaction: default` com `status.mode: full-access` e `permissionMode: bypassPermissions`, e o turno seguinte também não perguntou. Gasto total das verificações com Claude: cerca de US$ 0,8.

*Correções da revisão (2026-12-12),* sobre `a833716`. Cada achado foi reproduzido antes da correção, e cada um tem teste que falha no código anterior:

1. **Aceito numa conversa valia em outra.** O registro `allowed` leva o `sessionId` da conversa e só é carregado se o agente volta a ela; o motor o apaga (lista vazia, sem `sessionId`) quando o agente é removido, quando é adicionado de novo com outra conversa e em qualquer troca de conversa (evento `session` com outro id, ou `sessionId` do resultado do turno), além de `resetSession`. Antes do primeiro id o aceito fica em memória e é gravado quando o id chega. Os pedidos guardam o agente que os fez (`owner`); `removeAgent` os expira na hora, e `resolveApproval`/`answerQuestion` de um pedido de outra encarnação devolvem `false`. O fim do turno abandonado expira só os pedidos daquele agente, não os de um novo com o mesmo nome.
2. **Chave de aprovação do Codex incompleta.** A entrada passada ao host (e comparada) é o conjunto de parâmetros do pedido menos `threadId`, `turnId`, `itemId`, `startedAtMs`, `approvalId`, `conversationId`, `callId` e `elicitationId`, em todos os formatos (comando, arquivo, permissões, elicitação de MCP e os dois antigos). No `apply_patch` atual entram também as mudanças do item. Mudou a forma da entrada mostrada ao cliente: no formato antigo, `command` agora é a lista crua e o arquivo vem em `fileChanges`. No Claude a entrada já era a da ferramenta inteira (o que roda); `blocked_path` e afins derivam dela.
3. **Argumentos que contradizem o modo.** `AgentAdapter.checkSpec` (opcional) recusa, com `mode`, as opções de permissão (lista no README, conferida no `claude --help` da 2.1.346: além das pedidas, `--permission-prompts`, `--add-dir`, `--agent`, `--agents`, `--plugin-dir` e `--plugin-url`, porque agentes e plugins podem trazer modo, regras ou ganchos de permissão próprios). No Codex, as chaves de `config` listadas no README, mais qualquer uma com "approv" no caminho. O motor chama antes de mudar qualquer coisa, em `addAgent` e `updateAgent`; o servidor e a CLI passam por eles. Ficaram de fora, de propósito: a opção `allowedTools` do Claude (uma pré-aprovação explícita do próprio dono do agente) e os ganchos e regras das configurações do usuário, que o motor não vê.
4. **Codex seguia com o modo recusado.** O estado de modo da sessão passou a mutável. Revisor recusado em `thread/start`, `thread/resume` ou `turn/start`: a sessão passa a `approval-required` e repete o pedido (rebaixar é sempre mais restrito); a recusa na retomada não é mais "conversa perdida". Modo de plano recusado: aquele turno falha (repetir fora do plano executaria o que era só para planejar) e a sessão para de mandar `collaborationMode`; os turnos seguintes rodam no mesmo processo, fora do plano. *(Errado, revisto na quinta revisão: quem pediu plano não pode acabar executando; veja abaixo.)*
5. **Plano no Codex com acesso total.** Em plano, sandbox `readOnly` na thread e em cada turno, com a política de aprovação do modo; de volta a `default`, o sandbox do modo. No Claude, o teste confere que em `full-access` + `plan` o único `--permission-mode` é `plan` e não há `--dangerously-skip-permissions`.
6. **Correções de modos.** `setCapabilities` guarda a interseção para `modes`: uma correção só tira. `approval-required` é o piso: com `mode` e `capabilities.modes` vazio (ou sem o modo), vai `approval-required`; só um adaptador sem o campo fica sem modo.
7. **Contrato.** `planMode` quer dizer só "tem interação de plano"; capacidade nova `planApproval` (Claude sim, Codex não). `Snapshot.allowed` continua obrigatório; anotado nas pendências.
8. O teste de interrupção do plano espera o primeiro pedaço do plano.

*Correções da segunda revisão (2026-12-12),* sobre `f1fe7d6`. Cada achado foi reproduzido antes da correção (os testes novos falham no código anterior; para os do Codex e da CLI, rodados com o arquivo de `f1fe7d6` no lugar):

- **A. O aceito e os pedidos pertencem à sessão** (decisão da coordenação). Cada `adapter.open()` cria um `SessionContext` (o objeto do agente, a conversa em que a sessão está e o que foi aceito nela); `requestApproval`, `requestUserInput`, `onStatus`, `onCommands` e `onCapabilities` são fechamentos sobre ele e, quando ele não é mais o da sessão viva (`closeSession` o solta), recusam na hora. O conjunto começa com o gravado só se a sessão retoma exatamente a conversa do registro `allowed`. Um pedido guarda o contexto e a conversa; `acceptForSession` só é lembrado se os dois ainda valem, senão é gravado e entregue como `accept`. Gravação só com id; a troca de conversa esvazia e apaga. Saiu o mapa por agente e o "aceito à espera do id" fora da sessão. Os métodos públicos `requestApproval(nome, …)` e `requestUserInput(nome, …)` continuam (o `strelay serve` usa o segundo para o `ask` ao usuário) e vão para o contexto vivo do agente. Testes: os três roteiros da revisão (aceito antes do id e processo trocado; pedido de `old` aceito depois de `new`; sessão removida chamando com o substituto em turno), dois agentes no mesmo `sessionId`, e os anteriores (reinício, outra conversa, remoção).
- **4. Alteração de arquivo sem as mudanças.** Um pedido do servidor que nomeia um turno e chega antes da resposta a `turn/start` entra na fila dos eventos adiantados e é tratado na ordem em que chegou (depois do `item/started` que traz as mudanças). E, se as mudanças do item não são conhecidas, a entrada leva `changesUnknown` com um id aleatório: informação que falta nunca deixa dois pedidos iguais. CLI falsa: `patch-early-<arquivo>` e `patch-unknown`.
- **5. Servidor MCP do motor reservado.** `checkSpec` recebe `mcpName`; com ou sem `mode`, o Codex recusa qualquer chave sob `mcp_servers.<nome>` e o Claude recusa `--mcp-config` em `extraArgs` (outro arquivo poderia definir um servidor com o nome do motor, cujas ferramentas são pré-aprovadas; os servidores de plugins têm nomes próprios, com prefixo). As chaves do Codex são lidas como ele as lê (aspas duplas e simples, espaços em volta dos pontos) antes de comparar. Além disso, as chaves do motor vão depois de `options.config` no RPC. Mudança para quem usava `--mcp-config` em `extraArgs` sem `mode`: agora é recusado.
- **6. As duas recusas na mesma mensagem.** O `turn/start` tenta de novo enquanto a recusa for do revisor (que só pode acontecer uma vez), e trata a do modo de plano em qualquer tentativa: no fim daquele turno o registro já diz `approval-required` e `interaction: default`, e a mensagem seguinte roda.
- **7. Agente gravado inválido.** `strelay serve` recria os agentes gravados dentro de um `try`: o que falha (qualquer falha de `addAgent`) é avisado no stderr e marcado `removed` pelo método novo `engine.retireAgent(nome)`; o servidor sobe com os outros. Agente do config que falha continua impedindo a subida. Teste novo `test/cli.test.ts`, que sobe o `strelay serve` de verdade (sem agentes) com `--token-stdin`.

Observado: numa das rodadas completas, o teste antigo "a server that never answers turn/start…" (prazo de 300 ms por pedido) falhou uma vez sob carga e passou nas três rodadas seguintes; não mexi nele.

*Correções da terceira revisão (2026-12-12),* sobre `370fcd4`. Cada achado foi reproduzido antes da correção (os testes novos falham no código anterior):

1. **Pedidos do Codex de outra conversa ou de outro turno.** Antes de ir ao host, o adaptador confere `threadId` (ou `conversationId`, nos formatos antigos) contra a thread da sessão e, se o pedido nomeia um turno, que seja o corrente; senão responde na hora com a recusa do tipo do pedido (tabela `REFUSALS`) e o motor nem fica sabendo. Um turno já encerrado (`stale`) ou nenhum turno rodando também recusam. A CLI falsa ganhou `req-thread`, `req-old` e `req-legacy-thread`, e o pedido de `go` passou a trazer `threadId` e `turnId`, como o Codex real.
2. **Ponte por segredo da sessão.** Cada `adapter.open()` gera um segredo (`randomBytes(24)`) no contexto da sessão; a URL da ponte é `/mcp/<segredo>`, e a ponte resolve a chamada pelo segredo (`BridgeCaller`), não pelo nome. `closeSession` (e com ele a remoção, o `resetSession` e o `stop()`) revoga o segredo; a ponte responde 404 e uma chamada já aberta é recusada. `ask`, `send` e `list_agents` passam pelo contexto; o `ask` ao usuário chega a `onUserAsk(de, texto, sessão)` com um terceiro parâmetro novo, `askUser`, preso à sessão que perguntou. Saíram da API pública `engine.requestApproval(nome, …)` e `engine.requestUserInput(nome, …)`; o `strelay serve` usa `askUser`. O segredo fica fora de registros e eventos (teste); aparece no arquivo de MCP que o adaptador do Claude grava na pasta de trabalho do motor, nos parâmetros de `thread/start` do Codex e, com `STRELAY_DEBUG=1`, na saída de depuração do Codex.
3. **Uma gravação por operação.** O que apaga o `allowed` vai no mesmo `commit` que a mudança que o causa: `addAgent` com outra conversa, `removeAgent` (o registro com `removed` é gravado na hora, junto, e de novo no fim do turno abandonado), `retireAgent`, `resetSession`, a troca de conversa (com o registro do agente) e o fim do turno; o "aceito na sessão" é gravado com a resolução do pedido. Teste com o gatilho SQLite que faz falhar só a gravação do `allowed`: em `retireAgent`, `resetSession` e `removeAgent`, nada da operação fica.
4. **Pedido antes da resposta a `turn/start`.** Decisão seguida: um pedido não fica retido. Vai ao host na hora com `turnUnconfirmed` (um id aleatório) na entrada e com `RequestOptions { once, signal }`: o motor não responde com o aceito da sessão e trata `acceptForSession` como `accept`, e o adaptador responde `accept` ao Codex. Quando a resposta a `turn/start` mostra que o turno do pedido é outro, o adaptador o retira (`AbortSignal`): ele expira e o Codex recebe a recusa. As notificações continuam na fila dos adiantados; um pedido de alteração de arquivo procura nela o item de que fala, para mostrar as mudanças. `SessionInput.requestApproval` e `.requestUserInput` ganharam esse terceiro parâmetro opcional.
5. **A → B → A.** O contexto tem `epoch`, que sobe a cada troca de conversa; o pedido guarda o valor da hora em que foi feito e só é lembrado se ele não mudou.
6. **Tabelas em `config`.** `options.config` é achatado até as folhas em caminhos com pontos (segmentos que não são simples vão entre aspas; tabelas vazias saem) antes de ir ao Codex. A conferência das chaves reservadas e de permissão continua sobre os caminhos normalizados.
7. README: as configurações do próprio usuário (settings do Claude Code, `config.toml` do Codex) podem pré-aprovar ferramentas, e o motor não as vê nem as limita.
8. `test/cli.test.ts` encerra num `afterEach` o `strelay serve` que ainda estiver de pé.
9. `requestTimeoutMs` do Codex aceita um prazo por método (`{ "turn/start": 300 }`); os testes de prazo deixam curto só o pedido que tem de estourar (`initialize`, `turn/start`, `turn/steer`). Rodado `test/codex.test.ts --repeats 12` e `test/codex.test.ts test/sessions.test.ts --repeats 6`, cada um em paralelo com `npm test`: tudo passou.

*Correções da quarta revisão (2026-12-12),* sobre `e5d87c7`. Reproduzidas antes da correção (os testes novos falham no código anterior):

- **A. O "aceito na sessão" deixou de ser gravado** (decisão da coordenação; reproduzido: com `A → B → A` em resultados de sessões já encerradas, a aprovação antiga voltou sozinha). O conjunto vive só no contexto da sessão e morre com ele; a sessão seguinte começa vazia, mesmo retomando a mesma conversa. Saíram o registro `allowed`, `Snapshot.allowed`, o evento, o limite de 256, a carga na subida e as limpezas que só existiam para ele (`allowedSaved`, `allowedDropped`, `storedAllowed`). Ficam: callbacks presos ao contexto, pedido com o contexto e o contador de trocas, `acceptForSession` que vira `accept` quando o contexto não é o vivo ou a conversa mudou, troca de conversa esvaziando o conjunto. Um registro `allowed` num arquivo de quem rodou esta branch é ignorado (teste). Os blocos anteriores sobre gravar e limpar o `allowed` ficam como histórico.
- **B. `config` do Codex como veio** (decisão da coordenação; reproduzido: o achatamento mudava chaves literais com ponto ou aspas, e `mcp_servers: null`, `[]` ou `false` na raiz passavam). O achatamento saiu. `mcp_servers` dado inteiro na raiz, com qualquer valor, é recusado com ou sem `mode`, com a mensagem pedindo caminhos (`mcp_servers.<nome>.<campo>`); chaves sob `mcp_servers.relay` continuam recusadas, sob outros nomes passam.
- **C1. Pedido adiantado sem `turnId`.** Todo pedido que chega antes de o turno estar confirmado (resposta a `turn/start`, ou `turn/started` no `/compact`) é não confirmado e vai com `once` e `turnUnconfirmed`, tenha ou não `turnId` (o `execCommandApproval` antigo não tem; a elicitação pode vir com `turnId: null`). Só é retirado na confirmação se nomeia outro turno.
- **C2. Ponte.** (a) Cada ferramenta confere na hora de agir que o contexto ainda é o vivo (`list_agents` incluído). (b) Uma chamada é recusada se o processo da sessão já não está vivo (`alive: false`), mesmo antes de o motor fechá-la. (c) O arquivo de MCP do Claude, que leva o segredo, tem nome por sessão (`mcp-<agente>-<uuid>.json`), é criado com modo 0600 (sem efeito no Windows) e é apagado quando a sessão fecha ou o processo morre. Limite conhecido: ele fica em `input.workDir`, a pasta de rascunho do motor (`.relay`, que no `strelay run` e no `strelay serve` fica ao lado do config e, em geral, dentro da pasta de trabalho dos agentes); outro agente na mesma pasta pode lê-lo enquanto a sessão vive. Aceitável para um motor local de um usuário; a estrutura de pastas não mudou nesta tarefa.
- **C3. `/compact`.** Quando o `turn/started` diz o id da compactação, os pedidos pendentes que nomeiam outro turno são retirados, como na resposta a `turn/start`. CLI falsa: `--compact-foreign`.

*Correções da quinta revisão (2026-12-12),* sobre `70cbc9a`, só com commits novos (a tarefa 14 foi feita em cima de `70cbc9a`). Reproduzidas antes da correção (os testes novos falham no código anterior):

1. **Plano recusado virava execução** (decisão da coordenação, que substitui a da segunda revisão). Um agente com `interaction: 'plan'` nunca executa por conta própria. O motor recusa todo turno de um agente que pede plano e cujo registro não tem `planMode` (adaptador sem modo de plano, ou a sessão descobriu que o CLI não o tem), antes de abrir o processo: falha `permission`, `sessionReusable: true`, texto `PLANLESS` (novo, em `src/types.ts`), até o `interaction` gravado deixar de ser `plan`. Codex: a recusa de `collaborationMode` põe `planMode: false` e falha o turno com essa explicação; o sandbox é `readOnly` sempre que o agente pede plano (antes, só enquanto a sessão mandava `collaborationMode`). Claude: em plano, o turno espera o CLI dizer seu modo (resposta ao `initialize` ou linha `init`); se ele começou fora de `plan`, o adaptador põe `planMode: false` e não escreve o turno. *(Revisto na sexta revisão: a espera saiu; a conferência no Claude é reativa.)* `status.interaction` fica `plan`. O teste da engine que dava modo de plano a um adaptador sem ele mudou para `interaction: 'default'`; o da segunda revisão (recusas do revisor e do plano na mesma mensagem) agora espera a falha e só roda depois de `interaction: 'default'`.
2. **Processo que saiu e cujo stdout continua aberto.** `openJsonl` ganhou `running`, que fica falso no evento `exit` (ou `error`) do processo; o `alive` dos dois adaptadores passou a ser `alive && child.running`, e a ponte, que já conferia `alive`, deixa de servir a sessão assim que o processo sai. As linhas que ainda chegarem pelo stdout seguem tratadas como antes. CLI falsa: `orphan-die` (um descendente `detached` com o stdout herdado por 4 s; sem `detached` o Windows não atrasou o `close`).
3. **Arquivo de MCP do Claude.** Apagado também quando a abertura falha (`spawn` que lança, como com um byte NUL no modelo), e o motor descarta o contexto e o segredo de uma sessão que não abriu. Apagar é melhor esforço: uma falha ao apagar não lança. Teste da falha ao apagar com `vi.mock('node:fs')` em `test/cleanup-failure.test.ts`.
4. **Tipos fora do contrato no arquivo.** A retomada por cursor (`eventsAfter`) só devolve eventos dos tipos do contrato (`RECORD_TYPES` em `src/store.ts`); a fotografia já só lia esses tipos. O que houver de outro tipo no arquivo (o `allowed` das primeiras rodadas) é ignorado nas duas.

*Correções da sexta revisão (2026-12-12),* sobre `72217b0`, só com commits novos. Reproduzidas antes da correção (os testes novos falham no código anterior):

- **A. Claude: conferência do modo de plano reativa** (decisão da coordenação). Saiu a espera pela confirmação do modo antes do prompt, que tinha três defeitos (liberava o prompt depois de um `plan` seguido de `default`; guardava a interrupção pedida durante a espera; esperava até o tempo-limite quando o `initialize` não dizia o modo). Agora o prompt é escrito na hora. O adaptador acompanha todo anúncio de modo; com o agente em plano e sem `ExitPlanMode` aceito na sessão, um modo que não é `plan` interrompe o turno na hora (com `cancel_queued`), põe `planMode: false` e o turno termina `permission`, `sessionReusable: true`, com a explicação de que o CLI não está em modo de plano (o modo dito vai no texto); um turno depois disso nem é escrito, e o motor já recusa os seguintes. A janela entre o prompt e o anúncio fica a cargo do CLI: em plano o agente sobe com `--permission-mode plan`, nunca com os argumentos de acesso total, e fora do plano o CLI pergunta antes de escrever. Uma interrupção do motor é sempre repassada. CLI falsa: `--plan-then-default`, `--slow-initialize`, `--no-initial-mode`. O `ExitPlanMode` aceito continua (teste "an approved plan goes on in the run mode"): o adaptador marca a saída do plano ao aceitar, antes da linha de status que o CLI manda.
- **3. Correções de capacidade por execução do motor** (aceito como está). Um agente recriado depois de um reinício volta a declarar `planMode: true` e a recusa é redescoberta na primeira tentativa; com o registro em `plan`, o sandbox do Codex é `readOnly` e o Claude sobe em `plan`. Dito no README.
- **5. Arquivo de MCP do Claude criado por último.** É gravado logo antes de o processo subir, dentro do bloco que o apaga se a subida falha; as opções do Claude são validadas antes (`allowedTools` e `extraArgs` listas de textos, `permissionMode` e `effort` textos, `isolated` booleano), na abertura e no `checkSpec` (então `addAgent` e `updateAgent` recusam o tipo errado).
- **6. Codex: recusa do modo de plano em qualquer ponto, só para quem pede plano.** (a) Uma recusa da API experimental no `initialize` tem o mesmo tratamento da recusa em `turn/start`: `planMode: false` e, para quem pede plano, falha `permission` com a explicação. (b) Um agente em `default` cujo `collaborationMode` (ou API experimental) é recusado não falha: o pedido é repetido sem o campo (ou sem a API), `planMode: false`, e segue. CLI falsa: `--no-experimental`.
  - *Divergência da decisão:* a decisão pedia não ligar a API experimental para quem não pede plano. Conferido no Codex 0.175.0 com uma sonda real (2026-12-12): uma thread posta em plano continua em plano quando retomada por um processo sem a API experimental (respondeu "I'm in Plan Mode…" e não criou o arquivo pedido); só um `turn/start` com `collaborationMode: default`, que exige a API, a tira do plano. Sem ela, um agente que voltou para `default` ficaria preso no plano. Então a API continua ligada para quem tem `interaction` (`plan` ou `default`); a recusa dela em `default` é tratada como acima.

*Correções da sétima revisão (2026-12-12),* sobre `84806d5`, só com commits novos. Os quatro defeitos, todos no modo de plano do Claude, foram reproduzidos com a CLI falsa; os testes novos falham no código anterior. Decisões da coordenação:

- **D1. Plano conta como modo dado.** A recusa de argumentos (`extraArgs` no Claude) e de chaves (`config` no Codex) de permissão vale com `mode` ou com `interaction: 'plan'`. Um agente em plano nunca sobe com `--allow-dangerously-skip-permissions` nem `--dangerously-skip-permissions`; a aceitação do `ExitPlanMode` não pede `bypassPermissions` (pediria em vão). Em `full-access` + `plan`, depois do plano aprovado o Claude segue perguntando; o acesso total volta com um processo aberto fora do plano.
- **D2. Saída indevida do plano fecha o processo.** Antes o adaptador interrompia e esperava o CLI: uma permissão que chegou depois da interrupção foi apresentada ao usuário e o `allow` aplicado, e um prompt cancelado só com o ACK deixava o turno esperando o prazo geral. Agora: `planMode: false`, o turno termina na hora como `permission` (`sessionReusable: true`) com a explicação, e o processo é morto (a árvore, como em `close()`); daí em diante nada dele é lido (`shut`) nem respondido. Os pedidos pendentes no host expiram com o fim do turno. CLI falsa: `--leave-plan` (status `default` e pedido de permissão na mesma escrita), `--ack-only-interrupt`.
- **D3. Só o anúncio da conversa e do processo correntes.** O adaptador guarda as conversas por que o processo já passou (`/clear`); um anúncio com o `session_id` de uma delas é ignorado inteiro. Um anúncio fora de um turno só atualiza o status. CLI falsa: `--stale-status`, `--status-between`.
- **D4. A aceitação tira o registro do plano.** O evento `interaction` sai quando o host aceita o `ExitPlanMode` (antes de o `allow` ir ao CLI), não quando chega a linha de status; testado com a linha antes, junto e depois do `result` (`--plan-status=before|with|after`).

*Correções da oitava revisão (2026-12-12),* sobre `be2df3a`, só com commits novos. Reproduzidas com a CLI falsa antes da correção (os testes novos falham no código anterior):

1. **Conversa corrente do Claude.** Saiu o conjunto de conversas "passadas". A conversa corrente do adaptador só muda pelas linhas que trocam de conversa: `system`/`init`, `conversation_reset` (o `/clear`) e `result` (o que encerra um turno, que depois do `/clear` já vem com o id novo). Antes, qualquer linha com outro `session_id` (inclusive `system`/`status`, `stream_event`, `assistant`) a trocava. Para a conferência do plano só vale o anúncio cujo `session_id` é exatamente o da conversa corrente (a resposta ao `initialize`, sem id, também vale). A CLI falsa passou a mandar `conversation_reset` no `/clear`; `--unknown-status`, `--old-then-current`.
2. **Argumentos do construtor.** Com `mode` ou plano, o `checkSpec` do Claude confere também os `baseArgs` contra a mesma lista de argumentos de permissão; o do Codex confere as sobreposições `-c`/`--config` (nas duas formas) dos argumentos do construtor contra as mesmas regras de `config` (servidor do motor reservado sempre; chaves de permissão com `mode` ou plano). A mensagem diz "the adapter's arguments have …".
3. **Id da conversa na recusa pelo primeiro `init`.** A troca de conversa é tratada antes de qualquer outra coisa da linha, então o motor recebe o id antes de o turno terminar pela saída do plano, e o processo seguinte abre com `--resume`.
4. **Processo descartado que ainda não saiu:** fica para a tarefa 14, que faz o motor esperar o processo anterior do mesmo agente sair antes de abrir outro; a espera deve cobrir também o processo que o adaptador do Claude mata em `leavePlan`.
5. **Pedidos de um turno encerrado e saída do plano.** Cada turno, nos dois adaptadores, tem um `AbortController`; ao encerrar o turno (resultado, falha, saída do plano, processo morto) o adaptador o aborta, e os pedidos feitos nele, passados com `signal`, expiram na hora: `resolveApproval`/`answerQuestion` devolvem `false`. No Codex o sinal se soma ao da confirmação do turno (`AbortSignal.any`). O registro passa a `interaction: default` quando o `allow` do `ExitPlanMode` é escrito no CLI (o evento `interaction` sai depois da escrita); se não é escrito, fica em `plan`. CLI falsa: `--plan-then-fail` (pedido e `result` de falha numa escrita só), `--ask-then-leave`.

*Correções da nona revisão (2026-12-12),* sobre `648ed47`, só com commits novos. Reproduzidas com as CLIs falsas antes da correção (os testes novos falham no código anterior):

- **Regra 1: nada sai para o CLI em nome de um turno ou sessão encerrados, e nenhum pedido novo deles entra no motor.** Claude: toda resposta a um pedido do CLI passa por `respond`, que escreve só se a sessão está aberta (`shut` falso, `alive`) e o turno em que o pedido chegou ainda é o corrente; `close()` marca `shut` antes de encerrar o turno, então um `allow` (ou a resposta a uma pergunta) que o host dá enquanto o motor para não chega à CLI, e sem a escrita o registro não sai do plano. Um `can_use_tool` sem turno em andamento recebe a recusa na hora, sem chegar ao motor. Codex: um pedido sem turno em andamento é recusado na hora, tenha ou não `turnId` (antes só os que nomeavam um turno); toda resposta passa por `reply`, que escreve a do host só se o turno do pedido ainda é o corrente e, senão, a recusa do tipo do pedido (com a sessão aberta). CLIs falsas: `--response-log` no Claude; `--answer-log`, `done-then-legacy` e `done-then-elicit` no Codex.
- **Regra 2: a conversa corrente do Claude só muda por uma linha do turno em andamento.** `init`, `conversation_reset` e `result` só trocam a conversa com um turno rodando; o critério do `result` é o mesmo que o adaptador já usa para ele (todo `result` que chega com um turno em andamento é desse turno, inclusive as partes de um turno estendido por mensagem direcionada; o que chega sem turno é descartado). O `/clear` cujo id novo só vem no `result` continua trocando a conversa. CLI falsa: `--late-old-result`, `--new-default`, `--no-reset-line`.
- **Avulso: opções do construtor do Codex.** `-c` em todas as formas (`-c k=v`, `-ck=v`, `-c=k=v`, `--config k=v`, `--config=k=v`). Conferido no `codex --help` da 0.175.0, e verificado que o Codex aceita opções globais antes de `app-server` (`codex --sandbox danger-full-access app-server` respondeu ao `initialize`): com `mode` ou plano são recusadas `-s`/`--sandbox`, `-a`/`--ask-for-approval`, `-p`/`--profile` (um perfil pode trazer política e sandbox), `--dangerously-bypass-approvals-and-sandbox`, `--dangerously-bypass-hook-trust`, `--approve-for-me`, `--full-auto` e `--add-dir`, nas formas longa, com `=` e curta colada. Ficaram de fora `--enable`/`--disable` (recursos experimentais, sem relação conhecida com aprovação) e as opções de conexão remota.

*Não verificado de verdade (inclusive depois das revisões):* as correções das nove revisões só com CLIs falsas (fora a sonda acima), nenhuma com agentes reais (em especial a ponte por segredo com um Claude e um Codex de verdade); as correções da revisão só com CLIs falsas, nenhuma com agentes reais; o que o `auto` dos dois barra; o Claude com um modo desligado nas configurações do usuário (só a CLI falsa com `--refuse-mode`); um Codex sem `approvalsReviewer` ou sem `collaborationMode` (só a CLI falsa); o "aceito na sessão" depois de reiniciar o motor com um CLI real (só adaptadores do teste); `strelay run`/`serve` com `mode` no config; o servidor e o staticCore com os campos novos (só o cliente de teste); se o modo de plano do Codex fica na thread depois de `thread/resume` (o adaptador manda `collaborationMode` em todo turno, então não depende disso).

---

## 14. Conversas: histórico por agente, título, arquivo e bifurcação

**Problema.** Um agente tem uma conversa só. `session.reset` a esquece para sempre, mesmo que o CLI ainda a tenha em disco; não há como voltar a ela, dar-lhe um nome, nem partir de uma conversa para explorar outro caminho sem perder a original. Um agente removido só volta se o cliente souber recriá-lo com as mesmas opções.

**No T3** (commit c7c6075; levantamento em `notes/levantamento-t3.md`, seção 1). A thread é a conversa do app e a sessão do provedor é um anexo substituível. `thread.fork` cria uma thread nova com `forkedFrom`; na primeira mensagem ela vira bifurcação nativa (`forkSession` no Claude, `thread/fork` no Codex) ou contexto portátil quando o provedor não bifurca. Há arquivar, desarquivar, renomear e título gerado por uma chamada barata ao modelo. Não copiamos: título gerado por modelo, fixar, adiar, grupos, importação de sessões nativas.

**Levantado nos CLIs** (Claude Code 2.1.346 e Codex 0.175.0; `sondas/achados.md`, itens 6 e 7).
- Claude: `--resume <id> --fork-session` cria uma conversa nova a partir da antiga. O `session_id` novo só aparece na linha `system`/`init` do primeiro turno. A original continua retomável e não recebe o que se disse na bifurcação.
- Codex: `thread/fork` devolve uma thread nova, que lembra da conversa até ali e é independente. Ela volta ao modelo e ao esforço padrão: quem bifurca reenvia `model` e as políticas. `forkedFromId` não é confiável em `thread/list`.

**O que fazer.**

*Histórico de conversas*
- Registro novo `conversation`, um por conversa de um agente: `{ agent, sessionId, title?, createdAt, lastUsedAt, forkedFrom? }`. É criado quando o adaptador informa uma sessão nova e atualizado a cada turno que roda nela.
- `session.reset` (e o `/clear`) deixa de apagar: a conversa antiga fica no histórico e o agente começa outra.
- `session.switch { agent, sessionId }` (`engine.switchSession`): o próximo turno do agente continua essa conversa. Só para conversas do histórico do próprio agente; recusado no meio de um turno. O que foi aceito "na sessão" não acompanha a troca: ele vive na sessão aberta (tarefa 13) e a troca de conversa fecha o processo.
- `session.forget { agent, sessionId }` (`engine.forgetSession`): tira uma conversa do histórico. Não apaga nada do CLI. A conversa atual não pode ser esquecida.
- Título: `session.rename { agent, sessionId, title }`. Sem título dado, vale o começo da primeira mensagem do usuário naquela conversa (cortado em 80 caracteres), gravado quando a conversa é criada.

*Arquivar e restaurar um agente*
- `agent.remove` já guarda o registro e a conversa. Falta a volta: `agent.restore { name }` (`engine.restoreAgent`) recria o agente removido com o adaptador, as opções, os pares e a conversa que ele tinha. Recusado se o nome está em uso ou o adaptador não está registrado.

*Bifurcar*
- `agent.fork { from, agent }` (`engine.forkAgent`): cria o agente descrito em `agent` (mesma forma de `agent.add`; o que faltar vem do agente de origem) com uma conversa que começa como cópia da conversa atual de `from`.
- `SessionInput` ganha `forkFrom?`: a sessão a bifurcar na abertura. Capacidade nova `fork`. Claude: `--resume <forkFrom> --fork-session`. Codex: `thread/fork` e depois os turnos na thread nova, reenviando modelo e políticas como já faz a cada turno.
- A bifurcação acontece na abertura da primeira sessão do agente novo, isto é, no primeiro turno dele. Até lá o registro do agente leva `forkFrom`. Se a abertura falhar, o turno falha com a classe certa e o agente continua com `forkFrom`, para tentar de novo.
- Recusado quando: `from` não tem conversa; `from` está no meio de um turno; o adaptador de `from` não declara `fork`; o adaptador pedido é diferente do de `from` (levar a conversa entre CLIs diferentes é a tarefa 17).
- O registro `conversation` da bifurcação leva `forkedFrom { agent, sessionId }`.

*Estado e contrato.* `Snapshot.conversations`; evento `conversation`. Um registro novo não precisa de migração, mas os arquivos antigos não têm histórico: na subida, cada agente com `sessionId` e sem registro de conversa ganha um. Versão 0.7.0. `PROTOCOL_VERSION` não sobe. Uma linha em "Pendências do staticCore".

*CLI e documentação.* `strelay run --resume` continua valendo. `README.md`: conceitos (conversa e agente), comandos do servidor, API, "Escrever um adaptador".

*Também nesta tarefa: aviso de nova tentativa do Codex.* Quando o modelo está sem capacidade, o `codex app-server` manda a notificação `error` com `willRetry: true` (visto no 0.175.0: `message: "Reconnecting... 1/5"`, `codexErrorInfo: "serverOverloaded"`, `additionalDetails: "Selected model is at capacity…"`) e o turno fica mudo até a tentativa dar certo ou esgotar. Hoje o adaptador ignora essas notificações, o que é certo para a falha do turno, mas o cliente não vê nada. Passam a virar `notice` de nível `info`, com o código `retrying` e o texto da mensagem e dos detalhes; continuam sem encerrar o turno.

**Fora do escopo.** Título gerado por modelo; listar ou importar conversas que o CLI tem e o motor não conhece; apagar conversas do CLI; bifurcar a partir de um ponto anterior da conversa; bifurcar entre adaptadores diferentes (tarefa 17).

**Pronto quando.**
- `test/engine.test.ts`, com adaptador falso: o histórico cresce com `reset`; `switch` volta a uma conversa e o turno seguinte a continua; `forget`; `rename` e o título automático; `restore` de um agente removido; `fork` e cada recusa; o aceito na sessão não vaza entre conversas.
- CLIs falsas e testes em `test/sessions.test.ts` e `test/codex.test.ts`: os argumentos e mensagens da bifurcação; o id novo chegando no primeiro turno; falha na abertura.
- `test/state.test.ts`: o histórico sobrevive a um reinício; arquivo da versão anterior ganha os registros de conversa na subida.
- `test/server.test.ts`: os comandos novos.
- Verificação com agentes reais (tarefas pequenas, `haiku`): nos dois CLIs, a bifurcação lembra de uma palavra combinada na conversa original e a original não vê o que se disse na bifurcação; `switch` volta a uma conversa anterior. Diga o que foi e o que não foi conferido.
- `npm run typecheck`, `npm test` e `npm run build` passam.

**Feita em 2026-12-12.** Pacote em 0.7.0; `PROTOCOL_VERSION` continua 1 (só acréscimos: registro e evento `conversation`, `Snapshot.conversations`, `AgentRecord.forkFrom`, capacidade `fork`, cinco comandos, código de aviso `retrying`); esquema continua na versão 1. Notas para as próximas tarefas:

*Modelo.*
- Registro `conversation { id, agent, adapter, sessionId, title?, createdAt, lastUsedAt, used, forkedFrom?, forgotten? }`, um por agente, tipo de adaptador e `sessionId` (*revisto na revisão, item 2: era por agente e `sessionId`, com a chave `id`*). O motor guarda todos num mapa em memória, carregado na abertura. Nasce quando o adaptador informa uma conversa nova (evento `session` ou, sem ele, o `sessionId` do resultado), no mesmo `commit` que o registro do agente; `lastUsedAt` sobe a cada turno que roda nela (no `commit` do fim do turno). `addAgent` com `sessionId` (dado ou guardado) cria o registro que faltar.
- Esquecer não apaga: põe `forgotten: true`. O registro continua, e o evento leva o registro inteiro, como os outros; um `delete` no log quebraria a regra de que todo evento traz o registro. Uma conversa esquecida que o CLI volta a informar é trazida de volta.
- **Identidade pelo nome, decidida aqui.** O staticCore remove os agentes ao fechar um projeto e os cria de novo com `agent.add` ao reabrir, contando que a conversa continue (`syncCommands` em `model.ts`). Por isso o nome continua sendo a identidade persistente: `agent.add` com o nome de um removido é aquele agente, com conversa, histórico e bifurcação pendente. O que pertence a um processo ou a uma remoção continua preso ao objeto (pedidos, fila, ponte, contexto da sessão), como na tarefa 13. Consequências: `agent.fork` recusa um nome que o estado conhece (seria herdar o histórico de outro); `agent.add` com um adaptador de outro tipo não continua a conversa guardada (antes continuava, e o CLI falhava; o staticCore já mandava `session.reset` nesse caso) e as conversas antigas ficam no histórico, mas `session.switch` recusa conversa de outro tipo de CLI (`adapter` do registro).
- **Fim de turno de um agente substituído** (*revisto na revisão, item 1*). Antes, `removeAgent` seguido de `addAgent` (ou `restoreAgent`) na mesma pilha síncrona deixava o fim do turno abandonado gravar o registro antigo (`removed: true`) por cima do novo. Agora o fim do turno só grava o registro do agente e o histórico se não há outro agente com o nome no motor. Teste "restored while its removed self is still ending a turn".

*Decisões que a especificação não fixava (ou que mudei).*
1. `forgetSession` vale também para um agente removido (só mexe em registros); a conversa atual dele, a que `restore` retomaria, não pode ser esquecida.
2. `restoreAgent` aceita qualquer agente que o estado conhece e o motor não tem, removido ou só de uma execução anterior. Passa por `addAgent` com a definição guardada (`checkSpec` inclusive). O servidor recusa se não tem o adaptador; o motor, se o adaptador dado é de outro tipo.
3. Título automático: o começo da primeira mensagem **do usuário** que roda na conversa (não comando), numa linha, 80 caracteres com reticências. Se a conversa nasceu de uma mensagem de outro agente ou de um `/clear`, ela fica sem título até a primeira mensagem do usuário. Título dado: numa linha, cortado em 200; em branco é recusado; não há como limpar (um título limpo seria preenchido de novo pelo automático).
4. Limite de 100 conversas por agente (`MAX_CONVERSATIONS`); a menos usada (fora a atual) é esquecida no mesmo `commit` que cria a nova.
5. `resetSession` e `switchSession` tiram o `forkFrom` pendente (desistem da cópia). `switchSession` também fecha o processo, limpa `status.context` e é aceito com mensagens na fila e com o agente retido.
6. Um agente com `forkFrom` cujo registro não declara `fork` (o CLI se revelou sem bifurcação, ou foi restaurado num adaptador que não declara) tem o turno recusado antes de abrir o processo: `unknown`, `sessionReusable: false`. Começar uma conversa vazia passaria por cópia.
7. O motor e o adaptador do Claude ignoram um id de sessão igual ao da conversa copiada: a cópia nunca continua a original.
8. Os métodos novos do motor lançam erro com o motivo em vez de devolver `false` (o servidor manda o texto em `rejected`); os campos vindos do cliente são conferidos no servidor (`bad_request`) e no motor.
9. `agent.fork` sem `adapter` usa o mesmo objeto adaptador da origem (no motor e no servidor). Motivo: o Codex 0.175.0 não manda os totais de tokens herdados antes do primeiro turno da cópia (conferido de verdade, abaixo), e o adaptador do Codex só conhece os totais da thread original se for o mesmo objeto. Com eles, a primeira contagem da cópia cobra só o que ela gastou; sem eles, o turno fica sem `usage` (a regra de sempre: sem referência, a primeira contagem só marca).
10. O `TurnError` do Codex ganhou `additionalDetails`; o aviso `retrying` junta a mensagem e os detalhes.

*Histórico de um arquivo antigo: passo da subida, não migração.* A regra do `AGENTS.md` pede migração quando o código novo não lê o arquivo antigo. Aqui ele lê: falta só um tipo de registro, e o formato de nada mudou. Uma migração subiria `SCHEMA_VERSION` e faria a 0.6.0 recusar o arquivo depois (ela não abre esquema maior) sem mudança de formato que justifique. Por isso `recover()` cria, no mesmo `commit` da recuperação, o registro de cada agente (removidos inclusive) que tem `sessionId` e não tem o registro da conversa, com `createdAt`, `lastUsedAt` e título tirados dos turnos que rodaram nela (`turn.sessionId`). É idempotente: abrir de novo não grava nada (teste). Conversas antigas que o agente já tinha deixado (resets anteriores) não são reconstruídas: os turnos não guardam o tipo do adaptador.

*Levantado nos CLIs* (sondas da coordenação, itens 6 e 7 de `sondas/achados.md`, e as verificações abaixo):
- Claude Code 2.1.346: confirmado pelo motor que o id da cópia só aparece no `init` do primeiro turno. Um CLI sem `--fork-session` sai com "unknown option" no stderr; o adaptador põe `fork: false` no agente e falha com `sessionReusable: false` (só com a CLI falsa: não há CLI antigo à mão). As conversas do Claude ficam por pasta de trabalho, então uma cópia com outra `cwd` não acha a original (anotado no README, não conferido).
- Codex 0.175.0, `thread/fork` com `excludeTurns: true` e as mesmas configurações de `thread/start` (`cwd`, `model`, `sandbox`, `approvalPolicy`, `approvalsReviewer`, `developerInstructions`, `config`): a resposta traz `thread.forkedFromId`; `thread/started` vem depois da resposta; **nenhum `thread/tokenUsage/updated` antes do primeiro turno**, e a primeira contagem da cópia já soma os totais herdados (15.137) ao gasto do turno (17.970). Um Codex sem o método foi suposto responder com "unknown variant" citando `thread/fork`, ou "method not found" (texto não conferido).
- Codex, nova tentativa: a notificação `error` com `willRetry: true` traz `error.additionalDetails`.

*Verificado de verdade, pelo motor* (`engine.stop()` no fim, pasta temporária vazia por execução, nenhum `claude.exe`, `codex.exe` ou `node.exe` nosso sobrando; script fora do repositório):
- Claude haiku: `a` guardou FALCON; `forkAgent('a', { name: 'b' })` deixou `forkFrom` no registro até o primeiro turno; `b` respondeu FALCON e guardou BANJO; `a` listou só FALCON, `b` listou FALCON e BANJO; o registro de `b` perdeu o `forkFrom` e a conversa dele saiu com `forkedFrom`. `resetSession('a')`, TULIP numa conversa nova e `switchSession('a', <primeira>)`: `a` listou só FALCON. Títulos automáticos certos (o de `b` cortado com reticências).
- Codex `gpt-6-luna`, esforço `low`: o mesmo roteiro, mesmos resultados; `b` com `status.model` `gpt-6-luna` e esforço `low` (reenviados no `thread/fork`). Depois da correção do item 9, o primeiro turno de `b` foi cobrado em 17.961 tokens de entrada, não nos 33 mil somados.
- Não verificado de verdade: `agent.restore`, `session.forget`/`rename` e os comandos pelo servidor (só testes); a falha de bifurcar uma conversa que o CLI apagou (só CLIs falsas); o aviso `retrying` (o Codex não ficou sem capacidade durante a verificação; só a CLI falsa); um CLI sem bifurcação; a recriação na subida de um agente com bifurcação pendente pelo `strelay serve` (só o teste de estado com `addAgent`).

*Correções da revisão (2026-12-12),* sobre `605c9a8`, depois do merge da quinta revisão da tarefa 13 (`72217b0`). Cada achado foi reproduzido antes da correção com um teste que falha no código anterior (bloco "what the review of task 14 found" em `test/engine.test.ts`, e os testes citados):

1. **Fim de um turno abandonado.** O fim do turno só grava o registro do agente e o histórico se o objeto do agente no motor ainda é o que começou o turno; senão grava só o registro do turno. Para isso `removeAgent` grava o registro já com `busy: false` (antes o fim do turno o corrigia). Cobre "recriado" e "recriado e removido de novo" na mesma pilha síncrona.
2. **Conversa por agente, tipo de adaptador e `sessionId`.** A chave do registro no SQLite passou a ser `[agent, adapter, sessionId]` (o `id` numérico continua, para os clientes; o próximo `id` sai do maior carregado). `switchSession` só acha conversas do tipo do agente; `forgetSession` e `renameSession` ganharam `adapter?` (comandos: `adapter?`), por padrão o do agente, e a recusa diz quando a conversa existe só noutro tipo. Um arquivo gravado por uma build desta branch antes da correção tem as linhas com a chave antiga; não há como confundi-las com as novas, mas regravadas elas se duplicariam. Não tratei: a branch não saiu numa versão.
3. **Turno e conversa juntos.** O registro do turno leva `sessionId` desde o começo quando retoma uma conversa, e é regravado no mesmo `commit` do evento `session` quando o CLI diz uma nova; a recuperação o preserva (teste "a turn cut by a crash keeps the conversation it ran in", com um segundo motor abrindo o arquivo com o turno em curso). Consequência para clientes: um turno em curso pode ter dois eventos `running`; o auxiliar `turnsStarted` dos testes passou a contar turnos, não eventos.
4. **Tokens do primeiro turno de uma bifurcação no Codex.** Aceito como limite, sem mudança: se a origem gasta mais um turno entre a cópia e a resposta a `thread/fork`, ou o adaptador é outro, ou o motor reiniciou, o primeiro turno da cópia fica sem `usage` (nunca com um valor errado). Anotado no README.
5. **Estado do adaptador por agente.** O adaptador do Claude guardava no objeto inteiro o que a linha `init` dizia dos comandos (os sem descrição e os que exigem terminal); passou a guardar por agente (`input.agent`). A CLI falsa anuncia `/child-only` só numa cópia (teste em `test/sessions.test.ts`). Revisto o resto: no Claude, custo acumulado, modo, sessão e comandos descritos já eram por sessão; no Codex, as contagens de tokens são por thread (uma por conversa; a cópia lê as da original de propósito), e não há outro estado entre processos. As capacidades corrigidas são do registro do agente, pelo motor.
6. **Ordem de uso sem relógio.** Campo `used` no registro: a ordem do último uso entre todas as conversas, de um contador do motor que só cresce (retomado do maior gravado; o passo da subida numera as conversas que cria pela ordem de `lastUsedAt`). O limite de 100 segue por ele, e nunca esquece a conversa atual (agente e tipo). Teste com o relógio parado.
7. **Título por `steer`.** O título automático é a primeira mensagem do usuário que o CLI recebeu na conversa: a que começou o turno ou uma que entrou nele. Uma mensagem que entra por `steer` numa conversa já conhecida e sem título a intitula no mesmo `commit` em que é marcada como entregue; se a conversa só é conhecida depois, o evento `session` e o fim do turno consideram as mensagens que já entraram.
8. **Uso e título só com a mensagem entregue.** O turno marca a mensagem como entregue quando a passa a `runTurn`/`runCommand`. Antes disso (o `open` falhou, o turno foi recusado), o fim do turno não mexe em `lastUsedAt`, `used` nem título.

Do merge da tarefa 13: `Store` só entrega aos clientes os tipos de registro do contrato; `conversation` entrou na lista, e um tipo novo que falte nela agora é erro de compilação. A recusa de turno da tarefa 13 (`TurnRefusal` com o resultado inteiro) substituiu a desta tarefa; a recusa de bifurcação sem `fork` usa a mesma classe.

*Correções da segunda revisão (2026-12-12),* sobre `13ef8b5`, depois do merge da sexta revisão da tarefa 13 (`84806d5`, sem conflitos). Cada achado tem teste que falha no código anterior (bloco "what the second review of task 14 found" em `test/engine.test.ts`, mais os de `test/sessions.test.ts` e `test/cli.test.ts` citados):

1. **Turno com o registro da conversa.** `TurnRecord.conversation`: o `id` do `ConversationRecord` em que o turno rodou, gravado junto com o `sessionId` (no começo, ao retomar; no `commit` do evento `session`; no fim). Turnos e custo se agrupam por ele. Pendência nova do staticCore.
2. **Uso e título só com sinal de trabalho.** A tentativa anterior marcava a entrega ao chamar `runTurn`, o que não cobre uma retomada recusada, uma recusa do modo de plano antes de escrever a mensagem, nem a recusa do primeiro turno de uma bifurcação. Agora o turno guarda `worked`: vira verdade no primeiro item (qualquer evento que vira item, inclusive o da mensagem que entrou por `steer`) ou num fim de turno sem erro, e só então o motor marca o uso e procura o título, no mesmo `commit` do item ou do fim. A criação de uma conversa (evento `session`, `agent.add` com `sessionId`) não é uso: nasce com `used: 0` e `lastUsedAt` igual a `createdAt`. Testes com o motor (adaptador que perde a conversa, adaptador que recusa) e com as CLIs falsas (Claude e Codex recusando `--resume`/`thread/resume` de `missing`; Codex recusando o primeiro turno em plano de uma bifurcação).
3. **Ordem do título.** O título sai de uma lista na ordem de entrega: a mensagem que começou o turno, depois as que entraram por `steer` na ordem em que entraram. Como a gravação é uma só (o ponto do item 2), a segunda não passa mais à frente da primeira. Saiu o título gravado na entrada do `steer`.
4. **"turno iniciado" uma vez só.** A apresentação dos eventos saiu de `src/cli.ts` para `src/render.ts` (sem efeitos ao importar, para poder testar); `createRenderer()` lembra os turnos já anunciados e ignora o segundo `running`.
5. **Um processo por agente de cada vez.** `AgentSession.exited?` (novo, opcional): resolve quando o processo saiu. `openJsonl` ganhou `exited` (evento `exit` ou `error`), e os dois adaptadores o repassam. Ao fechar uma sessão, o motor guarda, pelo nome do agente, a espera por esse sinal limitada a `interruptGraceMs` (o fechamento já mata o processo). Enquanto houver uma, a fila daquele nome não começa (a mensagem fica `queued`, editável, e a espera conta para `idle()`), e um turno que precisa reabrir a sessão no meio (instruções mudadas, processo morto) espera antes de abrir. Teste com adaptador que controla o `exited` (espera, `idle`, prazo) e com as CLIs falsas (o processo removido já tinha saído quando o turno do restaurado começou).

Não verificado de verdade nesta rodada: tudo só com adaptadores e CLIs falsas; em especial, a espera pelo processo antigo com Claude e Codex reais, e o sinal de trabalho num turno real que falha depois de produzir itens (o uso conta, como deve).

*Correções da terceira revisão (2026-12-12),* sobre `256f887`, sem novo merge da tarefa 13. Cada achado tem teste que falha no código anterior (bloco "what the third review of task 14 found" e os testes 1, 2, 5 e 5b de "what the second review…" em `test/engine.test.ts`, mais dois de `test/sessions.test.ts` com as CLIs falsas, em prazo de graça 0):

1. **O prazo não libera nada sozinho.** O motor guarda, por nome de agente, a última sessão aberta enquanto o processo dela não é visto saindo (`exited`). Para abrir outra: espera o prazo de graça; vencido, chama `close()` de novo (mata a árvore) e espera até `EXIT_CAP_MS` (5 s, fixo; um gancho `@internal` o troca nos testes). Saída confirmada, a sessão abre; senão o turno falha como `transport` ("the previous process of … did not end"), e a fila não fica presa (a mensagem seguinte tenta de novo, já sem o prazo de graça). `stop()` mata e espera, até o teto, todos os processos que ainda não saíram. Um adaptador sem `exited` segue como antes (README, "Escrever um adaptador").
2. **Temporizadores.** A espera usa temporizadores que seguram o Node (sem `unref`) e são limpos assim que a espera acaba, para não atrasar a saída de quem já não espera nada. Teste com um processo filho usando o motor como biblioteca (`test/fixtures/exit-wait.ts`): antes saía com código 13 no meio do `ask`. O único outro `unref` do motor é o do fechamento por ociosidade, de que nenhuma promessa depende; ficou.
3. **Sinal de trabalho por conversa.** O turno guarda em que conversa o CLI mostrou trabalho (`workedIn`): a corrente quando o item foi emitido (um item anterior à primeira conversa conhecida vale para ela), ou, no fim com resposta, a conversa em que o turno terminou. Só essa conversa ganha uso e título.
4. **Ordem do título.** A lista das mensagens entregues é montada na ordem dos eventos `steered` no fluxo do turno (com a conversa corrente de cada uma), não na das confirmações de `steer`. As que entraram sem evento (o turno acabou antes) vão no fim, na conversa em que o turno terminou.
5. **Qualquer fim de sessão.** A espera do item 1 vale para a sessão anterior com o mesmo nome terminada por qualquer caminho, pois o registro é feito ao abrir a sessão, não ao fechá-la. Teste com um adaptador que encerra o próprio processo no meio do turno (5b).

Não verificado de verdade: tudo com adaptadores e CLIs falsas; em especial, o caso da tarefa 13 (Claude real saindo do plano sem autorização) e um processo real que não sai depois de morto.

*Merge da `main` (2026-12-12),* com a tarefa 13 aprovada (`092cf3f`; merge `63d6bd4`). No adaptador do Claude, a conversa corrente passou a mudar só por `init`, `conversation_reset` ou `result` de um turno em andamento; a proteção da bifurcação (nunca adotar o id da conversa copiada) foi para essa regra. Teste novo com a CLI falsa do Claude: o processo que o próprio adaptador mata ao ver o plano abandonado já saiu quando a sessão seguinte abre (prazo de graça 0; a CLI falsa ganhou `--pid-file`).

*Correções da quarta revisão (2026-12-12),* sobre `769a21e`. A coordenação conferiu com agentes reais nesta branch: bifurcação, `reset` e `switch` no Claude `haiku` e no Codex, e um agente Claude perguntando a um agente Codex. Os dois achados eram do `stop()`; o teste roda o motor como biblioteca num processo filho (`test/fixtures/stop-timers.ts`), nos dois roteiros da revisão, e falha no código anterior (o `stop()` levava 11,9 s num; no outro o Node vivia 9,9 s depois dele):

1. **Um teto só.** O `stop()` marca o prazo (`exitCapMs`, 5 s) no começo, resolve na hora a promessa `halted`, com que toda espera por um processo anterior (da fila ou de um turno que reabre) desiste, mata de uma vez os processos ainda vivos (os das sessões abertas e os esperados) e espera todos em paralelo até esse prazo. Nenhum prazo de graça entra na conta; a mensagem que esperava é descartada com o resto da fila.
2. **Nenhum temporizador depois do `stop()`.** Todo `setTimeout` do motor passa por `setTimer`/`clearTimer`, que os guardam num conjunto; o fim do `stop()` limpa o que sobrar (esperas, prazo de turno, graça da interrupção, ociosidade, pedaços de texto). O teste confere que o Node sai menos de 1 s depois de o `stop()` resolver.

*Correções da quinta revisão (2026-12-12),* sobre `c3019cc`. Regressões do próprio `stop()` trazidas pela correção anterior; cada item tem teste que falha em `c3019cc` (bloco "stop(): what the fifth review of task 14 found" em `test/engine.test.ts`, e um em `test/state.test.ts` para a parada por falha de gravação):

1. **A lista do `stop()` é tirada no fim.** O motor guarda num conjunto (`unexited`) todo processo que abriu e que ainda não saiu, de qualquer agente ou sessão (o mapa por nome guarda só o último de cada nome). O `stop()` olha esse conjunto depois de tudo fechado e do `idle()`, e não no começo: entra o processo aberto ou fechado durante a própria parada (um `open()` que chama `stop()`).
2. **Um `stop()` só.** A promessa da parada é guardada antes de o encerramento rodar a primeira linha, então uma chamada de dentro dele (de `open()` ou de `close()` de um adaptador) recebe a mesma. E o motor chama `close()` uma vez por sessão (`closeOnce`): o `stop()` não fecha de novo uma sessão já fechada (um agente removido); só a espera da fila, passado o prazo de graça e fora de uma parada, chama `close()` outra vez, para matar uma árvore que o primeiro não derrubou.
3. **Uma espera não deixa nada para trás.** O sinal de parada deixou de ser uma promessa em que cada espera pendurava uma continuação; agora é um conjunto de ouvintes, e cada espera tira o seu quando termina. O teste confere, depois de 200 reaberturas, que não sobra ouvinte nem temporizador.
4. **Avisada da parada, a espera desiste.** `exitWithin` diz por que terminou (`gone`, `late` ou `stopped`); com `stopped`, ou com o motor já parado (a falha de gravação marca o motor parado antes de o encerramento começar), a espera devolve sem chamar `close()` nem criar outro temporizador.
5. README: um processo que não sai nem depois do teto pode continuar vivo depois de o `stop()` resolver.

O `setImmediate` do cancelamento de uma aprovação, fora do registro de temporizadores e anterior a esta tarefa, foi para a lista da seção 24.

*Correções da sexta revisão (2026-12-12),* sobre `0021337`. Testes no bloco "waits for an earlier process: what the sixth review of task 14 found" de `test/engine.test.ts`; os dois falham em `0021337` e contam chamadas, não o relógio.

1. **Uma observação da saída por processo.** O registro do processo, feito quando a sessão abre, é o único que se pendura em `exited`; quando ele resolve, marca o processo como saído e avisa um conjunto de ouvintes (`exitListeners`). Cada espera entra nesse conjunto e sai quando termina, por saída, prazo ou parada. Antes, cada espera vencida deixava uma continuação em `exited` (24 depois de 21 mensagens falhadas, na revisão); o teste usa um `exited` que conta as continuações: uma só, qualquer que seja o número de esperas.
2. **Uma espera por tentativa de abrir.** Quando a fila espera o processo anterior por uma mensagem e desiste, a mensagem segue ao turno marcada com essa desistência (`gaveUp`), e o turno falha na hora como `transport`, sem matar e esperar de novo. A mensagem seguinte é outra tentativa: espera uma vez (morte e teto, já sem a graça). O teste conta os `close()`: 2 para a primeira mensagem (o fechamento e a morte depois da graça), 3 depois da segunda.

Descartado por decisão da coordenação: um `close()` de adaptador que chama `stop()` do motor faz o motor entrar em `close()` de novo na mesma pilha. Não é cenário suportado (o adaptador não conhece o motor); a regra foi escrita no `AGENTS.md` ("Regras que o código mantém", adaptadores) e no README ("Escrever um adaptador"). O teste da quinta revisão com esse adaptador ficou como estava.

---

## 15. Delegação pelo agente: tarefas com resultado, criar agentes, cancelar e acordar

**Problema.** Um agente só fala com quem o cliente já criou, e de dois jeitos: `ask`, que o deixa parado até a resposta, e `send`, que não traz resposta nenhuma. Ele não consegue entregar um trabalho a outro agente, seguir com o seu e ser avisado quando o resultado chegar; não consegue criar um ajudante; e não consegue parar o que delegou.

**No T3** (commit c7c6075; levantamento em `notes/levantamento-t3.md`, seção 4). `delegate_task` cria uma thread filha de verdade, com modo nunca mais amplo que o do pai, e devolve na hora um `taskId`; o resultado inclui um campo `next` que diz ao agente para não ficar consultando. Quando o filho termina, o servidor põe na fila do pai uma mensagem de despertar com o resultado; vários filhos que terminam enquanto o pai está ocupado são juntados num despertar só (`planDelegatedCompletionDelivery` em `Orchestrator.ts`). Se o pai ainda está no turno e o provedor aceita mensagem no meio do turno sem cancelar ferramentas, o despertar entra no turno. `task_status` lê e `task_cancel` para a tarefa e as que estão abaixo dela. Uma pergunta do filho acorda o pai; aprovações ficam com o usuário. O T3 não tem limite de profundidade nem de quantidade. Não copiamos: gerações e estados de entrega (`pending`, `claimed`, `acknowledged`), espera bloqueante de 45 s, filho em outro ambiente, o segundo registro MCP do Codex.

**O que fazer.**

*Tarefa*
- Registro novo `task`: `{ id, from, to, messageId, text, status: 'running' | 'completed' | 'failed' | 'interrupted' | 'cancelled', result?, failure?, createdAt, endedAt?, delivered }`. `from` é quem delegou, `to` é quem executa, `messageId` é a mensagem que leva a tarefa. `delivered` diz se o resultado já foi entregue a quem delegou.
- A tarefa roda como um turno comum de `to`, iniciado por uma mensagem de `from` (nova variante de `MessageKind`: `task`). Ela termina quando esse turno termina: resposta em `result`, ou a classe da falha em `failure`.

*Ferramentas novas na ponte* (`src/bridge.ts`)
- `delegate { task, agent?, name?, role?, model? }`: entrega `task` e volta na hora com `{ taskId, agent }` e uma frase dizendo que o resultado chega sozinho, numa mensagem, e que não é para ficar consultando.
  - Com `agent`: um par existente (vale a mesma regra de `peers` de `ask` e `send`).
  - Sem `agent`: cria um agente filho e entrega a ele. O filho usa o mesmo adaptador e a mesma pasta de trabalho de quem delegou; `model` é opcional; o nome é `name` ou `<pai>-<n>`. O filho só fala com o pai; o pai passa a poder falar com ele.
- `task_status { taskId }`: o registro da tarefa (estado, resultado ou falha). Só tarefas que o próprio agente delegou.
- `task_cancel { taskId }`: para a tarefa. Se ainda está na fila, a mensagem é cancelada; se está rodando, o turno é interrompido, e as tarefas que esse turno delegou são canceladas também, em cascata. Devolve o estado final.
- As instruções que o motor acrescenta ao prompt do agente explicam as três, ao lado de `ask` e `send`.
- Como `ask` e `send`, as três agem pelo contexto da sessão que chamou (o segredo da ponte, tarefa 13), nunca por um nome passado como argumento. Uma chamada de uma sessão que não é mais a viva é recusada.
- Um agente filho é um agente como os outros: passa pela conferência de opções e de modo (`checkSpec`), pela espera do processo anterior do mesmo nome (tarefa 14) e ganha o seu registro de conversa.

*Limites e permissões*
- Um filho nunca tem modo mais amplo que o do pai: herda `mode` e `interaction` do pai (tarefa 13). Sem `mode` no pai, herda as opções do adaptador.
- `maxDepth` (padrão 3) e `maxChildren` por agente (padrão 8), opções do motor. Passou do limite, `delegate` é recusado com a explicação. `maxTurns` continua contando os turnos que se seguem a uma mensagem do usuário, tarefas inclusive.
- Um agente filho é criado pelo motor e marcado no registro (`parent`). Remover o pai remove os filhos. O cliente pode removê-los, mudar seus pares e falar com eles como com qualquer agente.
- Aprovações e perguntas do filho vão ao host, como as de qualquer agente; o pai não as responde. O registro do pedido já diz de que agente veio.

*Acordar quem delegou*
- Quando a tarefa termina, o motor manda a `from` uma mensagem (`kind: 'task_result'`, `from` igual a `to`) com o resultado ou a falha, e um campo `tasks` com os ids. O texto é feito para o agente ler: qual tarefa, o que foi pedido em uma linha, e o resultado.
- Se já há uma mensagem dessas na fila de `from` que ainda não começou, o resultado novo entra nela (um despertar só para vários resultados), em vez de criar outra.
- Com `from` no meio de um turno e adaptador que aceita mensagem no meio do turno (capacidade `steer`), o despertar entra no turno; senão espera na fila. Esta é a exceção à regra da tarefa 12 de que só o usuário direciona.
- `delivered` vira `true` quando a mensagem que leva o resultado começa (ou entra no turno).
- Se `from` foi removido, ou é o usuário, não há despertar: o resultado fica no registro.
- A proteção contra ciclo de `ask` não muda: uma tarefa não deixa ninguém esperando.

*Host*
- O usuário também delega: `task.start { to, text }` e `task.cancel { taskId }` no servidor (`engine.delegate`, `engine.cancelTask`). `Snapshot.tasks`, evento `task`.
- `turn.interrupt` ganha `tasks?: boolean`: interrompe também as tarefas que o turno delegou. `engine.stop()` encerra todas.
- Recuperação depois de uma queda: tarefa em andamento vira `interrupted`, sem despertar (o motor não reenvia nada sozinho); `engine.recovered` a lista.

*Documentação.* `README.md` (conceitos, ferramentas dos agentes, comandos, API) e as notas aqui. Versão 0.8.0. `PROTOCOL_VERSION` não sobe. Uma linha em "Pendências do staticCore".

**Fora do escopo.** Filho em adaptador diferente do pai (depende do catálogo da tarefa 16); espera bloqueante por uma tarefa (`ask` já é isso); o pai responder perguntas do filho; worktree por filho (tarefa 18); subagentes nativos do CLI como tarefas.

**Pronto quando.**
- `test/engine.test.ts`, com adaptador falso: delegar a um par e a um filho novo; o resultado chega como mensagem e acorda quem delegou; dois resultados com o pai ocupado viram um despertar só; despertar entra no turno quando o adaptador aceita; falha e interrupção do filho chegam como falha explicada; `task_cancel` na fila, rodando e em cascata; limites de profundidade e de filhos; modo herdado; remover o pai remove os filhos; nada disso deixa tarefa sem fim quando o motor para, o agente é removido ou o turno é abandonado.
- `test/state.test.ts`: tarefas sobrevivem a um reinício; a que estava rodando vira `interrupted`.
- `test/server.test.ts`: `task.start`, `task.cancel`, `turn.interrupt { tasks }`.
- Teste da ponte: as três ferramentas, a identificação de quem chama pela URL, e a recusa de `task_status` e `task_cancel` para tarefa de outro agente.
- Verificação com agentes reais (tarefas pequenas, `haiku`): um agente Claude delega uma conta a um filho, continua, e usa o resultado quando ele chega; o mesmo com um agente Codex delegando; `task_cancel` para um filho que está num `sleep`. Diga o que foi e o que não foi conferido.
- `npm run typecheck`, `npm test` e `npm run build` passam.

**Feita em 2026-12-12.** Pacote em 0.10.0 (era 0.8.0; a tarefa 11 entrou antes na `main` com 0.9.0); `PROTOCOL_VERSION` continua 1 (só acréscimos: registro e evento `task`, `Snapshot.tasks`, os tipos de mensagem `task` e `task_result`, `MessageRecord.tasks`, `AgentRecord.parent`, os comandos `task.start` e `task.cancel`, `turn.interrupt { tasks }`). Esquema continua na versão 1, sem migração: pela regra do `AGENTS.md`, o código novo lê o arquivo antigo como está (falta só um tipo de registro, que a 0.7.0 também não lê: a fotografia e a retomada por cursor dela só entregam os tipos que conhece) e os campos novos são opcionais. Uma migração subiria `SCHEMA_VERSION` e faria a 0.7.0 recusar o arquivo sem mudança de formato que justifique (o mesmo raciocínio da tarefa 14). Notas para as próximas tarefas:

*Modelo.*
- Registro `task { id, from, to, messageId, text, status, result?, failure?, createdAt, endedAt?, delivered, turn?, child?, wake? }`. Além da especificação: `turn` (o turno de `from` em que foi delegada; é o que a cascata e a posse usam), `child` (`to` foi criado para ela) e `wake` (a mensagem `task_result` que leva o resultado). `result` guarda a resposta ou, sem resposta, a explicação que um `ask` daria (`explain`); `failure`, a classe.
- Em memória, só as tarefas que não terminaram (`tasks`, por id), cada uma com o objeto do agente que a delegou (`owner`), a mensagem, os pedidos de quem espera o fim (`task_cancel`) e as marcas `cancelling` e `quiet`. Termina uma vez só (`endTask`), que devolve as mudanças para o `commit` de quem a termina e o que fazer depois dele; sai do mapa ali. As terminadas ficam só no SQLite (`Store.get`, novo).
- A mensagem `task_result` em memória leva os registros das tarefas que carrega (`results`), para marcar `delivered` no `commit` em que ela começa um turno ou entra num (`deliveredChanges`). Morre com a mensagem.
- **Posse sem conjunto que cresce.** `AgentState.since` é o próximo id de turno quando o objeto do agente foi criado. Os turnos dele, e portanto as tarefas que delegou, têm ids a partir dali; os do agente anterior com o mesmo nome, abaixo. `task_status` e `task_cancel` só aceitam tarefa com `from` igual ao nome e `turn >= since`; o despertar vai só ao `owner`, se ele ainda é o agente do nome. Vale também depois de um reinício (os ids continuam do maior gravado).

*Decisões e divergências da especificação.*
1. **`delegate` só dentro de um turno**, e não num turno que já foi mandado parar ou já deu o resultado. A sessão fica aberta entre turnos, e a ponte a serve; uma tarefa delegada fora de um turno não teria turno a que pertencer (a cascata e a posse dependem disso), e uma delegada por um turno sendo parado escaparia da cascata que já rodou.
2. **Quem é acordado com um cancelamento.** Não há despertar quando quem cancela é o próprio agente que delegou (`task_cancel`: ele recebe o desfecho na resposta) nem para as tarefas canceladas em cascata (o turno que as delegou está sendo parado; acordá-lo começaria outro turno logo depois da interrupção). Cancelada pelo usuário (`task.cancel`, ou `message.cancel` da mensagem da tarefa), o agente é acordado. A especificação não dizia.
3. *(Revisto na revisão, item 7: o cancelamento é decidido na hora.)* **Desfecho de uma tarefa cancelada que termina ao mesmo tempo.** Vale o que o turno deu: com resposta, `completed` (o trabalho foi feito, e `task_cancel` devolve isso); sem resposta depois do pedido de cancelamento, `cancelled`. Parada pelo motor, sem resposta, `interrupted`. Removido quem executa, `failed` (`unknown`), como o turno abandonado.
4. *(Revisto na revisão, item 7: não espera mais.)* **`task_cancel` espera o fim.** A especificação diz "devolve o estado final"; o fim é limitado pelo prazo de graça da interrupção (o motor abandona o turno depois dele), então a chamada não fica presa.
5. **`from` da mensagem `task_result`** é quem executou a primeira tarefa nela; o texto diz quem executou cada uma. A especificação pedia `from` igual a `to` sem prever a junção de resultados de agentes diferentes.
6. **`delivered` com a mensagem começando**, como pedido: um turno que começa e é recusado antes de o CLI ver a mensagem (plano sem modo de plano, por exemplo) conta como entregue. Pelo `steer`, conta quando o adaptador aceita (ou, entrega incerta, quando o turno acaba sem dizer), não quando o agente lê (o item `message` marca isso).
7. **O despertar não passa pela recusa de `maxTurns`.** É o resultado de um trabalho que já passou por ela; recusá-lo perderia o resultado para o agente. Cada tarefa gera no máximo um despertar, então o excesso é limitado. Os turnos dele contam.
8. *(Revisto na revisão, item 4: a permissão do filho passou a ser sempre a do pai.)* **Filho e modos.** O filho recebe, além de `mode`, `interaction` e opções, as capacidades do registro do pai (o que a sessão do pai descobriu faltar, como um modo recusado), para não tentar de novo o que o pai já sabe que o CLI não tem. A especificação só pedia herdar na criação; mas um pai estreitado depois (`agent.update` para um modo menor, ou para plano) continuaria delegando a um filho mais amplo, que executaria por ele. Por isso o motor prende o filho aos agentes acima dele a cada abertura de sessão (`limitsAbove`/`modesAsked`): o modo mais estreito pedido por um ancestral e plano se algum planeja; uma mudança nisso troca a sessão aberta no turno seguinte (como uma mudança de instruções); a recusa de plano sem modo de plano vale pelo modo resultante; e, se o resultado difere do que o filho pede, `checkSpec` roda de novo com ele e, se recusa, o turno falha `permission` (assim um filho com opções que contradizem um modo não roda nele). O registro do filho guarda o que ele pede; `status` diz o que vale. Um turno do filho que já roda quando o pai muda termina como começou. Agentes sem `parent` não mudam em nada.
9. **Filho e nomes.** Um nome dado que o estado conhece é recusado (seria aquele agente, com a conversa dele); o gerado pula esses nomes. Até 64 caracteres. O modelo é conferido como um nome (sem espaço, sem começar por `-`), para não virar opção do CLI; o papel, até 2000 caracteres.
10. *(Revisto na revisão, item 8.)* **`parent` persiste pelo nome.** Um agente adicionado de novo com o nome de um filho (`agent.restore`, `strelay serve` depois de um reinício, ou `agent.add`) continua filho do mesmo pai, como continua a conversa. Assim `maxChildren`, `maxDepth` e a remoção em cascata valem depois de um reinício.
11. **O usuário que delega** solta a fila retida do agente (é uma mensagem do usuário), no mesmo `commit` da tarefa. Sem `to`, `task.start` é recusado: o usuário não cria filhos.
12. **Recusas.** Delegar a um agente que não se alcança, a si mesmo ou ao usuário grava uma mensagem `rejected` de `kind: "task"`, como `ask` e `send`; as recusas de criar filho (limites, nome, modelo, `checkSpec`) só lançam o erro, sem registro.
13. **`strelay run`/`serve`** aceitam `maxDepth` e `maxChildren` no topo do config. O `render` mostra a tarefa ao começar e ao terminar, e esconde a mensagem `task` (a linha da tarefa já a mostra).

*Uma gravação por operação.* Criar a tarefa grava o filho (com os registros que o `addAgent` grava), a lista nova de pares do pai, a mensagem e a tarefa num `commit` (para isso `add` virou `prepare`, que devolve as mudanças, e `enqueue` ganhou `place`). Terminar a tarefa grava o registro dela e o despertar (mensagem nova ou a juntada) no `commit` do fim do turno, do descarte da mensagem, do cancelamento na fila ou da parada; o `steer` do despertar só sai depois desse `commit` (`handOver`, a parte de `steer` que fala com o adaptador). Testes com o gatilho SQLite: falha na gravação da tarefa não deixa filho, mensagem nem pares novos; falha na gravação do despertar deixa a tarefa por terminar, e a recuperação a fecha.

*Verificado de verdade* (Claude Code 2.1.346 com `haiku` e Codex 0.175.0; motor da fonte, script fora do repositório, pasta temporária por execução, `engine.stop()` no fim, nenhum `claude.exe`, `codex.exe` ou `node.exe` nosso sobrando, conferido pela lista de processos antes e depois):
- Claude delega "17 * 23" a um filho novo (`a-1`, mesmo modo), responde CONTINUING e encerra o turno; o filho responde 391; o despertar começa um turno novo de `a`, que responde `RESULT 391`. Tarefa `completed`, `delivered: true`.
- Claude delega a mesma conta e roda um comando de 30 s no primeiro plano: o resultado entra no turno em andamento por `steer` (aceito aos 8 s, item `message` aos 35 s, quando o comando acabou), um turno só, resposta `FINAL 391`.
- `task_cancel` do próprio agente para um filho que roda um comando de 120 s (`node -e setTimeout`): o turno do filho é interrompido em menos de 1 s, a tarefa fica `cancelled`, sem despertar, e o agente recebe o registro na resposta. Achado: o Claude Code manda um `sleep` longo para o segundo plano sozinho (e o filho encerra o turno), então "um filho num `sleep`" foi conferido com um comando que não é `sleep`.
- Codex 0.175.0 (`gpt-6-luna`, esforço `low`), os mesmos três roteiros: a conta (CONTINUING, despertar num turno novo, `RESULT 391`); a conta com o pai num comando de 30 s (o resultado entrou no turno por `turn/steer` aos 7 s, item `message` na hora, `FINAL 391`, um turno só); `task_cancel` do filho num comando de 120 s (interrompido em 0,1 s, `cancelled`, sem despertar). A primeira tentativa no Codex bateu no limite de uso da conta (o turno falhou como `usage_limit`, como deve); rodado de novo depois da liberação.
- Processos: um `codex app-server -c thread_unload_delay_secs=0` novo apareceu na lista durante as execuções do Codex, iniciado por `cmd.exe /c codex.cmd`; o adaptador não usa o shell nem essa opção, então é de outro programa e não foi encerrado. Nenhum outro processo novo.

*Não verificado de verdade:* a junção de dois resultados num despertar, a cascata em profundidade, os limites, a remoção do pai, a recuperação e os comandos do servidor (só adaptadores e CLIs falsas e o cliente de teste); aprovações e perguntas de um filho com um CLI real; o staticCore com os campos novos.

*Correções da revisão (2026-12-12),* sobre `9e2d605`, depois do merge da `main` com a tarefa 24 (`23eb850`, sem conflitos). Os itens 2, 3 e 4 vieram da leitura e foram reproduzidos antes da correção. Cada item tem teste (bloco "what the review of task 15 found" em `test/engine.test.ts` e em `test/state.test.ts`, mais um em `test/server.test.ts`); rodados com o `src` de `23eb850`, todos falham, menos o do renderizador (o antigo também mostrava a tarefa uma vez só; a memória que ele guardava não é observável de fora e foi conferida por leitura).

1. **Desfecho só gravado.** `commit` conta as tentativas (`attempts`); `saved(antes)` lança o `StateFailure` se o motor falhou depois de uma tentativa do método. Vale para `delegate` (também depois de o turno da tarefa começar, cuja gravação acontece dentro dele), `cancelTask` (rejeita), `interrupt`, `removeAgent`, `updateAgent`, `editMessage`, `cancelMessage` e as mensagens do usuário (`deliver`: `submit`, `dispatch`, `ask`). Pela ponte, a ferramenta devolve erro; no servidor, `rejected`. Um método que não grava nada (um `interrupt` sem turno, depois da parada) não lança. O motor usa `stopTurns` (que nunca lança) no lugar de `interrupt` por dentro: no modo `interrupt` de uma mensagem e no `Immediate` do `cancel` de uma aprovação.
2. **Sessão no modo certo.** `sessionServes` compara, além das instruções e da configuração com que a sessão abriu, o modo e a interação em que ela está (`status`, o que o adaptador disse por último) com os que o agente tem de usar (`modesFor`); diferentes, a sessão é reaberta. Só compara o campo que os dois lados têm. Um filho que saiu do plano numa sessão própria tem o registro intacto (a interação dele é a do pai) e só o `status` muda, então volta ao plano no turno seguinte. Efeito em agentes sem pai: em `full-access` + plano no Claude, o turno seguinte ao plano aprovado abre um processo novo, já com acesso total (antes seguia perguntando no mesmo processo até outra reabertura); o teste da tarefa 13 mudou de acordo.
3. **Conferências depois das esperas.** A espera pelo processo anterior dentro do turno virou um laço: fecha a sessão que não serve, espera a saída e olha de novo, até não haver o que esperar. Só então, sem nenhum `await` até `adapter.open()`, rodam a recusa de plano sem modo de plano e o `checkSpec` do filho, com a configuração daquele momento.
4. **A permissão de um filho é a do pai** (decisão da coordenação). `settingsOf` dá a configuração com que um agente roda: a dele, se ninguém o criou; a do pai, para um filho (o modo que vale para o pai, `status.mode`, senão o que ele roda pedido; a interação; as opções), subindo pelos níveis. Saíram `limitsAbove` e `modesAsked`. O registro e o `spec` do filho acompanham (`settle`/`familyChanges`), no mesmo `commit` da mudança do pai (`updateAgent`, `setStatus` com outro `mode`, `followInteraction`) e ao abrir a sessão. `agent.update` num filho recusa `mode`, `interaction` e `options`. O `checkSpec` do filho roda antes de cada abertura com a configuração do pai.
5. **Tipos internos.** `deliver` (e com ele `submit`, `dispatch`, `ask` do usuário e `message.send`) só aceita `ask` e `send`. A junção de resultados procura a mensagem pelo que só o motor lhe dá (`results`), não pelo tipo.
6. **Uma gravação por operação.** `batch(run)` junta numa gravação só os `commit` de dentro dele, e `later(passo)` adia para depois dessa gravação o que chega aos adaptadores e a quem espera (a interrupção do turno, o despertar, a rejeição de quem esperava, o fechamento da sessão, a resposta de pedidos expirados). `interrupt` (a retenção e os cancelamentos em cascata), `cancelTask`/`task_cancel` (com a cascata) e `removeAgent` (o agente e todos os descendentes) rodam num lote.
7. **`task_cancel` na hora.** Uma tarefa em andamento termina `cancelled` no mesmo lote que manda o turno parar; a resposta não espera o turno nem o processo. Com isso uma tarefa cujo turno já tinha dado a resposta, mas ainda não a gravou, fica `cancelled`. Saiu a lista de quem esperava o fim da tarefa.
8. **Família pelo registro.** `parent` vem do registro guardado com o nome, de qualquer adaptador; adicionar ou restaurar um filho cujo pai não está no motor é recusado. A remoção em cascata procura, entre os agentes do motor, os que têm o removido em qualquer nível da cadeia de `parent` dos registros (`isBelow`).
9. **Tarefa nunca é comando.** Só uma mensagem do usuário que não é tarefa roda `runCommand`.
10. **Nome gerado.** Corta a parte do pai para `<pai>-<n>` caber em 64 caracteres.
11. **Tamanho.** Cada resultado vai ao aviso cortado em 16 KiB de UTF-8 (`WAKE_RESULT_BYTES`), sem partir um caractere, com uma linha dizendo que o inteiro está em `task_status`. O renderizador guarda só as tarefas em andamento; o fim de uma tarefa é gravado uma vez com `delivered: false`, e a regravação com `delivered: true` não é mostrada.

Verificado de novo com agentes reais depois da revisão: nada (as correções não mexem nos adaptadores; a mudança do item 2 em `full-access` + plano no Claude só foi conferida com a CLI falsa).

*Correções da segunda revisão (2026-12-12),* sobre `274248b`. Os dez itens foram reproduzidos com adaptadores e CLIs falsas antes da correção, com testes que falham em `274248b` (blocos "what the second review of task 15 found" em `test/engine.test.ts` e `test/state.test.ts`, e o último de `test/bridge.test.ts`, que ali esperava até o prazo):

1. **Configuração do filho só com sessões vivas.** `settingsOf`/`childSettings` sobem a cadeia de `parent` na hora de abrir: a raiz pelo registro; cada ancestral pelo que usaria se abrisse agora (o modo de cima, resolvido contra as capacidades do registro dele, e limitado pelo `status.mode` só se a sessão dele está viva). Testado com três níveis, a raiz estreitada e as sessões de baixo todas fechadas, todas vivas e só a do meio viva. Efeito: um filho já nasce com o modo a que o pai cairia (no teste antigo, `approval-required` em vez do `auto` que o CLI do pai recusou).
2. **Efeitos adiados conferem antes de rodar.** A entrega do aviso confere que o motor não parou, que quem delegou é o mesmo agente, que o aviso ainda está na fila dele como `queued` e, para o `steer`, que o turno é o mesmo e ainda aceita; senão nada (ou só `pump`). A interrupção adiada confere que o turno ainda é o corrente.
3. **A remoção encerra tudo na sua gravação.** O turno em andamento de cada agente removido é gravado `failed` ("agent removed") no lote da remoção, e a tarefa que ele executava com ele; o turno fica marcado (`settled`) e o fim dele não grava mais nada. As tarefas que os removidos delegaram terminam `cancelled`, sem despertar, com a cascata de `task_cancel` (o turno de quem as executa é mandado parar). *Divergência da nota 2 de "Feita em":* antes, a tarefa entregue a um par continuava depois da remoção de quem a delegou; agora termina (decisão da coordenação). Pedidos e fila, como antes, no mesmo lote.
4. **Ponte.** `close()` para de aceitar, fecha as conexões ociosas, espera até 1 s as respostas em curso e só então corta o resto. O `StateFailure` chega ao agente como erro da ferramenta, com a causa. O `stop()` pode levar até esse 1 s a mais, se uma chamada ficou pendurada.
5. **Nada vai ao adaptador se o lote não gravou.** `later(passo, sempre)`: só os passos que soltam quem espera (rejeições, respostas de pedidos expirados) e os que encerram o turno e a sessão de um agente removido rodam depois de uma gravação que falhou; a interrupção, o `steer` e o início de turnos, não.
6. **Filho restaurado ou recriado** sai de `prepare` com a configuração do pai (`childSettings`), e o `checkSpec` roda com ela.
7. **Recusa com gravação falha.** `reject` devolve o `StateFailure` quando o registro da recusa não foi gravado.
8. **Cancelamento na corrida com a resposta.** `stopTask` marca o turno (`cancelled`); no fim, o turno termina `interrupted`, com o custo e os tokens que o adaptador disse, e a resposta não acorda ninguém (a tarefa já tinha terminado).
9. **`dispatch` e `steer`.** Uma mensagem cuja entrada no turno não foi gravada fica marcada (`unsaved`), e a promessa de `dispatch` rejeita com o `StateFailure`. `submit` e `ask` não esperam essa promessa (a falha chega a eles por outro caminho) e a tratam para não deixar rejeição solta.
10. **Nenhuma sessão abre depois de uma falha.** `sessionFor` confere o motor depois das gravações de status e de configuração, antes de `adapter.open()`; o turno já conferia antes de `runTurn`.

Teste mais lento: "an approved plan goes on in the run mode" (`test/modes.test.ts`) já levava ~4 s sozinho desde a rodada anterior (cada iteração reabre o processo mais uma vez) e estourava os 5 s sob a carga da suíte inteira; ganhou prazo de 20 s.

Verificado de novo com agentes reais depois desta revisão: nada (os adaptadores não mudaram).

---

## 16. Catálogo de modelos e opções

**Problema.** O modelo de um agente é um texto livre, "no nome que o CLI aceita". Um cliente não tem como oferecer uma lista, saber que esforços de raciocínio cada modelo aceita, nem avisar que um nome não existe antes de o turno falhar. Um agente que delega a um filho (tarefa 15) escolhe o `model` no escuro.

**No T3** (commit c7c6075; levantamento em `notes/levantamento-t3.md`, seção 7). `orchestrator_capabilities` lista provedores, modelos e opções para os agentes; o catálogo vem de um manifesto embutido mais o que cada provedor anuncia depois de abrir uma sessão ("lazy config advertisement"). A regra de `docs/internals/03_providers.md` é que as sondas de fundo são passivas: nunca abrem uma sessão que sobe servidores MCP, roda hooks ou inicia login; sondas mais pesadas só a pedido. Não copiamos: o manifesto embutido e baixado, faixas de versão de CLI, instâncias de provedor, a troca de provedor (foi para a tarefa 17).

**Levantado nos CLIs** (Claude Code 2.1.346 e Codex 0.175.0; `sondas/achados.md`, item 8).
- Claude: a resposta ao `control_request` `initialize` traz `models[]`, cada um com `value`, `resolvedModel`, `displayName`, `description`, `supportsEffort`, `supportedEffortLevels`, `supportsAdaptiveThinking`, `supportsFastMode`, `supportsAutoMode` e `supportsThinkingOff`. Vem antes de qualquer turno e não gasta tokens.
- Codex: `model/list` devolve os modelos com `supportedReasoningEfforts` por modelo (alguns têm `ultra`), e há modelos ocultos.
- A conferir antes de implementar: os campos exatos de `model/list` nos tipos gerados (id, nome, descrição, padrão, oculto), e se o Claude e o Codex dizem qual é o modelo padrão.

**O que fazer.**

*O catálogo*
- `AgentModel = { id, name?, description?, efforts?: string[], default?: boolean }` em `src/types.ts`: `id` é o que se passa em `model`; `efforts` são os valores aceitos em `options.effort` para esse modelo, quando o CLI diz.
- `SessionInput` ganha `onModels?(models)`, nos moldes de `onCommands`: a sessão informa o catálogo quando o CLI o anuncia. Capacidade nova `models`.
- Registro novo `models`, um por tipo de adaptador (`{ adapter, models, updatedAt }`): o catálogo é do CLI instalado, não do agente. É regravado só quando a lista muda. `Snapshot.models`, evento `models`.
- Um agente novo de um adaptador que já tem catálogo não precisa esperar o primeiro turno: o catálogo já está no estado.

*Atualizar sem agente*
- `AgentAdapter` ganha `listModels?(options)`: sobe o CLI só para ler o catálogo e o encerra, sem turno e sem gastar tokens. A sonda é passiva: no Claude, sem os servidores MCP do usuário (`--strict-mcp-config`) e sem prompt, só o `initialize`; no Codex, `initialize` e `model/list`, sem `thread/start`. Tem prazo curto (o de `initialize`), nunca fica pendurada, e mata o processo em todo caminho.
- `engine.refreshModels(adapter)` e o comando `models.refresh { adapter }` chamam essa sonda e gravam o resultado. Só a pedido: o motor nunca sonda sozinho, nem na subida. Duas chamadas ao mesmo tempo para o mesmo adaptador compartilham a mesma sonda.
- No servidor, o adaptador é o nome registrado (`claude`, `codex`); adaptador desconhecido, ou sem `listModels`, é recusado.

*Para os agentes*
- Ferramenta nova na ponte: `list_models`, que devolve o catálogo do adaptador do próprio agente (o que estiver no estado; não dispara sonda). É o que um agente consulta antes de escolher o `model` de um filho em `delegate`.
- As instruções do motor mencionam a ferramenta junto de `delegate`.

*Conferência do modelo*
- `agent.add`, `agent.update` e `delegate` não passam a recusar um `model` que não está no catálogo: o catálogo pode estar velho, e o CLI é quem decide. Mas o `status` do agente ganha `modelKnown: boolean` quando há catálogo, para o cliente avisar.
- `options.effort` que o catálogo diz que o modelo não aceita: idem, só o aviso (`effortKnown`).

*Contrato.* `AgentModel`, o registro e o evento `models`, `Snapshot.models`, o comando `models.refresh`, a capacidade `models`, os dois campos de `status`. Versão 0.11.0. `PROTOCOL_VERSION` não sobe. Uma linha em "Pendências do staticCore".

*CLI.* `strelay models <adaptador>`: roda a sonda e imprime a lista.

**Fora do escopo.** Trocar o adaptador de um agente (tarefa 17); manifesto de modelos embutido; preços; modelos ocultos do Codex; opções além do esforço (modo rápido, raciocínio adaptativo) como campos próprios.

**Pronto quando.**
- CLIs falsas e testes em `test/sessions.test.ts` e `test/codex.test.ts` (ou arquivo novo): o catálogo informado pela sessão; a sonda sem turno (o que é enviado ao CLI, o prazo, o processo morto em todo caminho, inclusive quando o CLI não responde ou responde lixo); dois pedidos simultâneos.
- Motor e estado: o registro por adaptador, regravado só quando muda, sobrevive a um reinício; `modelKnown` e `effortKnown`; agente novo vê o catálogo existente.
- Ponte: `list_models` devolve o catálogo do adaptador de quem chamou.
- Servidor: `models.refresh`, as recusas, `Snapshot.models`.
- Verificação com os CLIs reais: a sonda nos dois, sem gastar tokens (confira que nenhum turno rodou), e a lista conferida com `claude` e `codex` à mão. Diga o que foi e o que não foi conferido.
- `npm run typecheck`, `npm test` e `npm run build` passam.

**Feita em 2026-12-12 (versão 0.11.0, acertada no merge).** `PROTOCOL_VERSION` continua 1; o esquema continua na versão 1.

*Conferido antes de implementar* (Claude Code 2.1.346, Codex 0.175.0).
- Codex, nos tipos gerados (`codex app-server generate-ts`): `ModelListParams { modelProvider?, cursor?, limit?, includeHidden? }`; `ModelListResponse { data: Model[], nextCursor: string | null }`; `Model` tem `id`, `model`, `displayName`, `description`, `hidden`, `supportedReasoningEfforts: { reasoningEffort, description }[]`, `defaultReasoningEffort`, `isDefault` e outros (camadas de serviço, modalidades, `upgrade`). O padrão é `isDefault`; oculto é `hidden`, e sem `includeHidden` o servidor já não os manda. `id` e `model` são iguais nos 8 modelos desta conta; o adaptador usa `model` (o que `thread/start` recebe) como `id` e põe o `id` do catálogo em `aliases` quando difere.
- Claude: a resposta ao `initialize` não tem campo de padrão; o padrão é a entrada `value: "default"` ("Default (recommended)"), que o adaptador marca `default: true`. `overflow` marca os modelos fora do seletor principal; eles ficam na lista. Um modelo sem `supportsEffort` (Haiku 4.5) dá `efforts: []`: o CLI diz que ele não aceita esforço.
- Sonda real do Claude (`-p --input-format stream-json --output-format stream-json --verbose --strict-mcp-config`, só o `initialize`): uma linha só na saída, a resposta (47 KB), em 0,7 s; nenhuma linha `system`, de hook ou de `init`, e nenhum arquivo novo em `~/.claude/projects`. Sonda real do Codex (`initialize`, `initialized`, `model/list`): 8 modelos em 0,9 s, nenhum arquivo novo em `~/.codex/sessions`. As listas batem com as de `sondas/d8-*.json` (14 e 8 modelos, mesmos ids, esforços e padrão).

*O que entrou.*
- `AgentModel { id, aliases?, name?, description?, efforts?, default? }`, `ModelsRecord { adapter, models, updatedAt }` (um por `kind`), `Snapshot.models`, evento `models`, `SessionInput.onModels`, `AgentAdapter.listModels(options)`, `ListModelsOptions { cwd, signal?, timeoutMs? }`, capacidade `models` (Claude e Codex), `AgentStatus.modelKnown` e `effortKnown`, `engine.refreshModels(adaptador)`, `engine.modelsOf(tipo)`, comando `models.refresh { adapter }` (resultado `{ models }`), ferramenta `list_models` na ponte e `strelay models <adaptador>`.
- `src/models.ts`: `cleanModels` limpa toda lista que chega ao motor, da sessão ou da sonda (id texto não vazio de até 200 caracteres, sem repetir; nome e descrição cortados em 200; até 16 aliases e 16 esforços de até 64 caracteres; até 200 modelos; um padrão só). `knownFlags` faz a conferência.
- `probeJsonl` (`src/adapters/process.ts`): sobe o CLI, escreve o pedido, lê as linhas e mata o processo em todo caminho (resposta, recusa, saída do processo, prazo, `signal`); só resolve depois de o processo sair, ou 5 s depois de matá-lo. Os dois adaptadores usam.
- Sessão: o Claude informa o catálogo na resposta ao `initialize`; o Codex pede `model/list` logo depois do `initialized`, em paralelo com o `thread/start`.

*Decisões (onde a especificação não dizia, ou foi mudada).*
- **`aliases`**, fora da especificação. Sem ele, `claude-opus-5-5` (o nome que o próprio `status.model` do Claude mostra, e que o `--model` aceita) seria um modelo desconhecido, porque o catálogo do Claude lista `opus`. A conferência aceita o `id` ou qualquer alias.
- **`modelKnown` sem `model`** vale `true` (o agente usa o padrão do CLI). **`effortKnown`** fica ausente quando o modelo não está no catálogo ou o catálogo não diz que esforços ele aceita; com `efforts: []`, qualquer esforço é `false`. Os dois são calculados pelo motor em `addAgent` (e `restoreAgent`, `forkAgent`), `updateAgent` e a cada mudança do catálogo do tipo, numa gravação só junto com o registro `models`. O adaptador nunca os manda.
- **Compartilhar por tipo.** Duas chamadas de `refreshModels` compartilham a sonda pelo `kind` do adaptador, não pelo objeto: o servidor cria um adaptador por comando. Dois nomes registrados no servidor com o mesmo `kind` (dois Claude com comandos diferentes) dividem a sonda e o registro; é a consequência de o registro ser por tipo. Uma falha não fica guardada: a chamada seguinte sonda de novo.
- **O que a sonda leva do adaptador.** Os argumentos do construtor (`baseArgs` do Claude; `args` do Codex, inclusive o atalho `.cmd` resolvido no Windows), porque são como o adaptador acha o seu CLI; nada de agente nenhum (`extraArgs`, `config`, modos, `effort`, `model`, `isolated`). O motor passa o seu `workDir` como `cwd`; `strelay models` usa a pasta temporária do sistema, num motor em memória que não grava nada.
- **Prazo.** 30 s nos dois (o do `initialize` do Codex); `timeoutMs` muda isso, e os testes o usam. O motor não passa prazo: o do adaptador vale.
- **`model/list` na sessão do Codex** não usa o pedido com prazo do adaptador, que troca o processo quando o servidor não responde: um servidor que não responde à lista não perde o turno por isso. O pedido pendente é solto quando o processo morre. Uma lista que falha no meio (uma página com erro) não é informada: parte da lista marcaria como desconhecidos modelos que existem. Até 5 páginas; a sonda segue a mesma regra.
- **`updatedAt`** é quando a lista mudou, não a última conferência: o registro só é regravado quando muda.
- **Lista vazia** é um catálogo (o CLI disse que não há nenhum); resposta sem lista é falha da sonda (`without a list of models`).
- **`stop()`** aborta as sondas em andamento logo no começo e espera que terminem (o processo saiu), dentro do mesmo teto de 5 s dos processos dos agentes. `refreshModels` depois de `stop()`, ou que termina depois dele, rejeita com "the engine is stopped" e não grava. Um catálogo que não pôde ser gravado faz `refreshModels` rejeitar com o `StateFailure`.
- **Migração: nenhuma.** O registro `models` é um tipo novo na mesma tabela, e os campos novos do `status` são opcionais: um arquivo antigo abre sem nada disso, e o código novo lê tudo dele. Um arquivo novo aberto por uma versão anterior também abre (a versão do esquema é a mesma); os registros `models` ficam lá sem uso, e a lista de tipos do contrato da versão anterior os filtra da recuperação de eventos.
- **Ganchos de teste:** nenhum. As CLIs falsas ganharam `--models=…`, `--mute-initialize`, `--refuse-initialize`, `--exit-on-initialize`, `--garbage-initialize` (Claude) e `--stdin-log=<arquivo>` (as duas), que grava a linha de comando, o pid e tudo o que chega.

*Com a tarefa 15* (merge de `origin/main` em 66780d6, 0.10.0). As instruções do motor descrevem `list_models` logo depois de `delegate` ("confira antes de dar um modelo a um ajudante"). Um filho criado por `delegate` é conferido como qualquer agente: `modelKnown` e `effortKnown` saem no registro dele, e são recalculados quando o pai muda as opções que o filho herda (o `settle` da 15 passa pelo `withKnown`). `list_models` segue o esquema estrito das outras ferramentas da ponte. Depois de uma falha de gravação, `refreshModels` passa pelo `answer()` da 15; uma sonda que o encerramento cortou rejeita com o `StateFailure` (`stoppedError`), porque `answer()` só converte o que resolveria.

*Verificado de verdade.* A sonda nos dois CLIs, pelo motor e por `strelay models`: as listas acima, nenhum turno (nenhuma linha de turno na saída do Claude, nenhum arquivo de sessão novo nos dois), nenhum processo sobrando; duas chamadas ao mesmo tempo compartilhando a sonda do Codex; `stop()` no meio de uma sonda do Claude (rejeitada, processo encerrado). Com um turno mínimo em cada CLI (haiku no Claude, `gpt-6-luna` com esforço `low` no Codex): o catálogo chegou pela sessão nos dois, `modelKnown: true` pelo nome `haiku`, `effortKnown: true`; um agente novo sem turno recebeu `modelKnown: false` para um modelo inventado e `effortKnown: false` para `ultra` no `gpt-6-luna`.

*Não verificado.* Um hook `SessionStart` ou um login pendente configurados de propósito durante a sonda do Claude (não apareceu nenhum, mas a conta não tinha um para provar); a paginação real do `model/list` (o Codex devolveu `nextCursor` nulo); o catálogo de outra conta ou plano; o Codex sem `model/list` (versão antiga).

*Correções da revisão (2026-12-12, sobre `8955df0`).* Dez achados, todos reproduzidos com CLIs falsas; cada um tem teste em `test/models.test.ts` (o 1 em `test/process-kill.test.ts`).

1. *Descendente vivo depois da sonda.* Um CLI que sai sozinho deixando um filho: não há mais árvore para matar pelo PID. Decisão da coordenação: é o limite que já valia para as sessões; nenhum mecanismo novo. `kill()` não tenta nada quando o processo principal já saiu (`running` falso, `exitCode` ou `signalCode` preenchidos); antes ele já parava pelo `exitCode`, e faltava o caso de um processo encerrado por sinal. Documentado em "Armadilhas conhecidas" no `AGENTS.md` e nas limitações do `README.md`.
2. *Ctrl+C em `strelay models`.* O comando foi para `src/cli-models.ts` (`modelsCommand`, que recebe de onde vêm os sinais, para o teste simular o Ctrl+C sem tocar no processo do vitest). `SIGINT` e `SIGTERM` param o motor, que mata a sonda e espera o processo sair; o comando sai com 130 e tira os tratadores. Os outros caminhos da CLI que sobem processos já tinham: `run` (interrompe os turnos, depois para o motor) e `serve` (para o servidor e o motor).
3. *Argumentos do construtor na sonda.* A sonda do Claude tira dos `baseArgs` as opções que carregam ou executam algo na subida (lista em `PROBE_UNSAFE_ARGS`, tirada do `claude --help` da 2.1.346: `--mcp-config`, `--settings`, `--setting-sources`, `--plugin-dir`, `--plugin-url`, `--agents`, `--agent`, `--add-dir`, `--file`, `--ide`, `--chrome`, `--remote-control`, `--worktree`, `--tmux`, `--cloud`, `--teleport`, `--from-pr`, `--environment`, `--resume`, `--continue`, `--session-id`, `--fork-session`, `--bg`, `--desktop`), como `--x=valor` ou como `--x` e os valores que o seguem (`--mcp-config` aceita vários). A do Codex tira as sobreposições `-c`/`--config` (todas as formas) de `mcp_servers`, `profile` e `profiles`, e `--startup-sign-out` e `--startup-oauth` (`codex app-server --help` da 0.175.0).
4. *Repetidos antes do limite, no Codex.* A página é lida num mapa por id; só ids diferentes contam para os 200, na sonda e na sessão. O limite de 5 páginas continua.
5. *`list_models` com argumentos.* Esquema estrito (`z.object({}).strict()`): um argumento é recusado (`isError`), não ignorado.
6. *Catálogo mutável exposto.* `refreshModels` (cada chamador, inclusive o que compartilha a sonda) e `modelsOf` devolvem cópias; o motor guarda uma cópia do que o adaptador deu.
7. *Indicadores velhos fora do motor.* Quando o catálogo de um tipo muda, a mesma gravação recalcula `modelKnown` e `effortKnown` de todos os registros de agente desse tipo no estado: os do motor, os de uma execução anterior e os removidos.
8. *`StateFailure` numa sonda que esperava.* Depois de uma falha de gravação, toda sonda pendente, e toda chamada seguinte, rejeita com o `StateFailure` (antes, a que esperava recebia "the engine is stopped").
9. *Apelido contra id exato.* A conferência procura o id exato em todo o catálogo antes de procurar apelidos.
10. *Capacidade sem `model/list`.* A sessão do Codex que recebe a recusa de método desconhecido corrige o agente com `onCapabilities({ models: false })`; um servidor só lento não muda nada. Pelo mesmo motivo, a sessão do Claude cuja resposta ao `initialize` não traz `models` também corrige.
11. *Testes de prazo.* O prazo que tem de estourar passou a 2 s, e o teste espera a CLI falsa registrar o que leu antes de conferir o PID. O teste da sessão do Codex que não responde ao `model/list` dá 200 ms a cada pedido da sessão (`requestTimeoutMs`) e espera 600 ms entre dois turnos: se o `model/list` ganhar o prazo dos pedidos, o processo é trocado e o PID muda.

*Segunda revisão (2026-12-12, sobre `0aec0ab`).* Seis achados, todos reproduzidos; cada um tem teste em `test/models.test.ts` que falha com o código de `0aec0ab`.

1. *Segundo sinal em `strelay models`.* Os tratadores eram `once`: o primeiro sinal os consumia, e o segundo, com a parada em curso, caía na ação padrão e encerrava o processo com a sonda viva. Agora são `on` e ficam até o comando terminar (saem depois de `engine.stop()`); um sinal repetido só espera a mesma parada, que tem o teto do `stop()`. O teste emite `SIGINT`, `SIGTERM` e `SIGINT` de novo durante a parada e confere que os tratadores continuam lá. Pelo mesmo critério, `strelay serve` passou de `once` para `on` (o `finish` já era idempotente); `strelay run` já usava `on`, e um sinal repetido só espera o mesmo `stop()`. Esses dois não têm teste: um sinal de verdade num filho, no Windows, mata o processo na hora.
2. e 3. *Decisão nova da coordenação: sem filtro nos argumentos do construtor* (substitui o item 3 da revisão anterior). A filtragem tentava adivinhar a gramática da linha de comando de dois CLIs e errava (`--settings --local.json`, `--mcp-config=a b`, um lançador `-r preload.cjs script`, `--profile` e `-p` do Codex). Os argumentos do construtor são de quem monta o adaptador no programa hospedeiro, não de um agente nem de um cliente do servidor (o `strelay` não põe nenhum). A sonda os usa exatamente como a sessão, mais o mínimo dela: no Claude, `-p`, `stream-json`, `--verbose` e `--strict-mcp-config`, sem prompt; no Codex, `initialize` e `model/list`, sem thread. Continua sem nada de agente nenhum. O teste confere a linha de comando inteira nos dois e o lançador com `-r`.
4. *Catálogo com muitos agentes.* `setModels` espalhava os registros em argumentos de `commit(...)`, o que estoura com ~140 mil, e já tinha trocado o catálogo em memória. Agora a lista vai inteira para `write`, e o lote acrescenta um a um em vez de espalhar; o catálogo e os registros dos agentes do motor só mudam na memória depois de a gravação dar certo (por `later()`, que não roda depois de uma falha). Teste com 150 mil registros; e, no teste da falha de gravação, `modelsOf` e o registro do agente continuam como estavam.
5. *Descartados ocupando vaga no Codex.* Cada modelo é limpo (`cleanModels`) ao entrar na página; só os que sobram contam para os 200. O limite de páginas continua.
6. *Capacidade `models` no Codex.* (a) A recusa é reconhecida também pelo código JSON-RPC `-32601` (o erro de um pedido leva agora o `code` da resposta), não só pelo texto. (b) Uma sessão posterior que lista modelos não devolve a capacidade a `true`: é a regra da tarefa 13, as correções de capacidade feitas por uma sessão valem até o fim da execução do motor e só retiram. Código sem mudança nesse ponto.

O teste antigo `approval requests in the old form reach the host too` (`test/codex.test.ts`), que sobe vários motores em sequência, estourou o prazo padrão de 5 s duas vezes com a suíte inteira (máquina carregada; o teste de 150 mil registros pesa); passou a ter 20 s.

---

## 17. Transferência de contexto entre conversas; troca de adaptador com a conversa

**Problema.** Uma conversa só continua no CLI em que nasceu. Bifurcar um agente só funciona dentro do mesmo adaptador (tarefa 14 recusa o resto); não dá para passar um agente do Claude para o Codex, ou o contrário, sem começar do zero; e não há como dar a um agente o que outro conversou.

**No T3** (commit c7c6075; levantamento em `notes/levantamento-t3.md`, seções 1 e 7). Um `ContextTransfer` liga uma conversa de origem a uma de destino, e é resolvido como bifurcação nativa, quando o provedor tem e a origem é do mesmo provedor, ou como contexto portátil: um `ContextHandoff` com um resumo e as mensagens do histórico, entregue dentro do prompt do primeiro turno do destino (`ContextHandoffDelivery.ts`), ou injetado (o Codex tem `thread/inject_items`). Comandos de barra não levam contexto junto: ele fica para o turno seguinte. Trocar de provedor numa thread (`ProviderSwitchService.ts`) cria uma sessão nova com esse contexto portátil, e é recusado com um turno em andamento. Há um limite de tamanho do contexto entregue. Não copiamos: resumo gerado por modelo, contexto incremental (só o que o destino ainda não viu), injeção nativa de itens, `merge_back`, a ferramenta para um agente transferir contexto.

**Decisões de desenho.**
- O contexto portátil é montado pelo motor a partir do que ele mesmo gravou (mensagens e itens da conversa de origem), sem chamar modelo nenhum: é uma transcrição, cortada num tamanho máximo, guardando o mais recente. Assim funciona entre quaisquer adaptadores e não gasta tokens para ser montado.
- Ele é entregue como um bloco de texto, delimitado e rotulado, antes da primeira mensagem que o agente de destino recebe. O bloco diz que é o histórico de outra conversa, para referência, e não instruções do usuário.

**O que fazer.**

*Montar o contexto*
- `engine.contextOf(agent, options?)`: a transcrição da conversa atual do agente (ou de uma conversa do histórico dele, por `sessionId`), em texto. Entram, na ordem: as mensagens que o agente recebeu (de quem e o texto), o texto final de cada turno, e uma linha por ferramenta usada (só o nome e, quando houver, o resumo do `detail` da tarefa 10: o comando, os arquivos alterados). Não entram: raciocínio, saída de ferramentas, pedaços parciais, anexos (só o nome), valores de pedidos de valor confidencial.
- Tamanho máximo configurável (`maxChars`, padrão 60 000, teto 400 000). Passou do limite, saem os turnos mais antigos, inteiros, e uma linha no começo diz quantos turnos ficaram de fora. Um turno sozinho maior que o limite é cortado no texto, com aviso.
- O formato do bloco é fixo e em inglês (é para o modelo ler), com marcas de começo e fim que o texto de dentro não consegue imitar (uma marca aleatória por bloco).

*Entregar*
- O agente ganha no registro `contextFrom?: { agent, conversation, createdAt }`: um contexto pendente. O primeiro turno do agente que chega ao CLI leva o bloco antes do texto da mensagem; o pendente é consumido quando o turno dá o primeiro sinal de que o CLI trabalhou (a mesma regra do título e do uso da tarefa 14). Um turno recusado ou que falha antes disso deixa o contexto pendente para o seguinte.
- Uma mensagem que é um comando do CLI não leva o bloco: ele fica para a primeira mensagem comum. Uma mensagem no meio do turno (`steer`) também não.
- O bloco é montado na hora da entrega, com a conversa de origem como estava quando o pendente foi criado (o motor guarda até que evento ou turno da origem o contexto vai; o que a origem conversar depois não entra).

*Usos*
- **Bifurcar sem bifurcação nativa.** `agent.fork` deixa de recusar quando o adaptador pedido é diferente do da origem, ou quando o adaptador não declara `fork`: cria o agente com `contextFrom` apontando para a conversa da origem. Com o mesmo adaptador e `fork` declarado, continua a bifurcação nativa da tarefa 14. O registro da conversa nova diz como nasceu (`forkedFrom` com `portable: true`).
- **Trocar o adaptador de um agente.** `agent.update` aceita `adapter`: o agente passa a usar outro CLI a partir do próximo turno. A conversa anterior fica no histórico (tarefa 14), o agente começa uma conversa nova no adaptador novo, com `contextFrom` apontando para a anterior. As opções específicas do adaptador antigo (`options`) são descartadas, salvo as dadas na mesma chamada; `model` volta ao padrão se não for dado; `mode`, `interaction`, `role`, `peers`, `mcpServers` e `tools` ficam, e passam pela conferência do adaptador novo (`checkSpec`), que pode recusar a troca. Recusado: no meio de um turno; para um agente filho (a configuração dele é a do pai); para um agente que tem filhos vivos.
- **Passar contexto de um agente a outro.** `context.send { from, to }` (`engine.sendContext`): marca em `to` um contexto pendente com a conversa atual de `from`. Um agente só tem um pendente: um novo substitui o anterior. Só o host faz isso; não há ferramenta na ponte.
- `context.clear { agent }` tira um pendente.

*Limites e cuidados*
- O texto da origem é dado, não instrução: o bloco diz isso, e o motor nunca interpreta o conteúdo (um texto da origem que parece um comando de barra ou um cabeçalho do motor não é tratado como tal: o bloco vem depois do cabeçalho e o conteúdo é escapado onde precisar).
- Permissão não se transfere: nada do que foi aceito na conversa de origem vale na de destino, e o modo do destino é o dele.
- A conta de `maxChars` roda sobre registros gravados, com custo limitado (não carrega a conversa inteira na memória mais de uma vez; conversas muito longas são lidas do fim para o começo).

*Contrato.* `contextFrom` no registro do agente, `portable` em `forkedFrom`, `adapter` em `agent.update`, os comandos `context.send` e `context.clear`. Versão a seguinte à que estiver na `main` no merge final. `PROTOCOL_VERSION` não sobe. Uma linha em "Pendências do staticCore".

**Fora do escopo.** Resumo gerado por modelo; contexto incremental; injeção nativa de itens no Codex; um agente transferir contexto por ferramenta; levar anexos ou arquivos; trocar de adaptador um agente com filhos.

**Pronto quando.**
- `test/engine.test.ts` ou arquivo novo, com adaptador falso: a transcrição (o que entra e o que não entra, a ordem, o corte pelos turnos mais antigos, o turno maior que o limite, a marca que o conteúdo não imita); entrega no primeiro turno comum; pendente mantido depois de turno recusado ou falho; comando e `steer` não levam; consumido uma vez só; `fork` entre adaptadores e sem `fork` nativo; troca de adaptador (o que fica, o que é descartado, as recusas, o histórico de conversas, `checkSpec` do adaptador novo); `context.send` e `context.clear`; a origem que continua conversando não muda o contexto já marcado; reinício do motor com pendente; agente de origem removido antes da entrega.
- CLIs falsas: o prompt que chega a cada CLI com o bloco, depois do cabeçalho do motor.
- Servidor: os comandos novos e `agent.update { adapter }`.
- Verificação com agentes reais (tarefas pequenas, `haiku`): um agente Claude guarda uma palavra, é trocado para Codex e lembra dela; o caminho inverso; um agente Codex bifurcado de um agente Claude lembra da palavra. Diga o que foi e o que não foi conferido.
- `npm run typecheck`, `npm test` e `npm run build` passam.

---

## 19. Pedidos novos: segredos e saída estruturada

**Problema.** Quando um agente precisa de um token ou de uma senha, o único caminho é o usuário colar o valor na conversa, onde ele fica gravado no estado, no log de eventos e na memória do modelo. E quem chama um agente por programa recebe texto livre: não há como pedir "responda com este formato" e receber um dado conferido.

**No T3** (commit c7c6075; levantamento em `notes/levantamento-t3.md`, seção 6). `request_secret` é uma ferramenta do servidor MCP do orquestrador: o agente pede um valor que só o usuário tem, o usuário o digita num cartão à parte, e o modelo nunca vê o valor; a ferramenta devolve uma referência de uso único ou o caminho de um arquivo só do dono, lido dentro de um comando. O pedido tem prazo (10 minutos por padrão) e pode ser recusado. `t3_submit_output` é a saída estruturada: a mensagem leva um JSON Schema (`outputSchema`), o agente entrega o resultado chamando a ferramenta com um JSON, o servidor confere contra o esquema e, se não bate, a recusa diz o que não coube para o agente corrigir e chamar de novo; o resultado fica no registro do turno. Uma mensagem com esquema nunca entra no meio de um turno. Não copiamos: a referência de uso único consumida por outras ferramentas, segredos colados na conversa, provedores de segredo (1Password), o cartão de link.

**O que fazer.**

*Segredo*
- Ferramenta nova na ponte: `request_secret { label, reason }`. Abre um pedido novo, `kind: 'secret'`, com `label` e `reason`, preso ao turno e à sessão que chamou, como os outros pedidos (expira com o turno; só o host responde).
- O host responde com `request.secret { requestId, value }` (`engine.provideSecret(id, value)`), ou recusa com `request.answer { requestId, answers: null }` como numa pergunta.
- O valor nunca é gravado: não entra em registro, evento, log da CLI, mensagem de erro nem saída de depuração. O registro do pedido guarda só que foi atendido (`resolved`) ou não.
- O motor grava o valor num arquivo próprio, numa pasta de segredos sob a pasta de rascunho (`<workDir>/secrets/`), com nome aleatório e modo 0600, e a ferramenta devolve ao agente o caminho desse arquivo e a instrução de usá-lo dentro de um comando (por exemplo, `--password-file <caminho>` ou `$(cat <caminho>)`) sem imprimir o conteúdo. O arquivo é apagado quando o turno termina, quando a sessão fecha e no `stop()`; a subida do motor apaga o que sobrou de uma queda.
- Limites: o valor tem tamanho máximo (64 KiB); um turno tem no máximo 8 segredos vivos.
- Limite conhecido, a dizer no README: o agente que recebe o caminho pode ler o arquivo e, com isso, o valor pode aparecer na saída de um comando. O motor garante que ele não passa pelo estado nem pelo texto da conversa por conta própria, não que o agente não o exponha.
- Sem host que responda pedidos (`approvals: false`), a ferramenta devolve a recusa na hora.

*Saída estruturada*
- `message.send`, `engine.ask`, `engine.submit` e `engine.dispatch` (mensagens do usuário) e `task.start` / `delegate` ganham `outputSchema?`: um JSON Schema. A mensagem com esquema nunca entra no meio de um turno (vira fila) e não pode ser um comando.
- Ferramenta nova na ponte: `submit_output { json }` (uma string com JSON). Só existe para o turno cuja mensagem pediu um esquema; fora disso é recusada. O motor confere o valor contra o esquema; se não bate, a recusa diz o caminho e o motivo, para o agente corrigir e chamar de novo; se bate, o valor é gravado no registro do turno (`output`) e a ferramenta confirma. Uma segunda chamada válida substitui a primeira.
- As instruções do turno dizem ao agente que a resposta tem de ser entregue por `submit_output` e mostram o esquema.
- O turno que termina sem `output` válido termina como falha (classe nova `output`, com a explicação), e quem esperava recebe a falha. Com `output`, `engine.ask` continua devolvendo o texto final; o dado está em `turn.output` (e em `task.output` quando é uma tarefa).
- Conferência do esquema: um validador pequeno, escrito aqui, para o subconjunto que importa (`type`, `properties`, `required`, `additionalProperties` booleano, `items`, `enum`, `const`, `minimum`, `maximum`, `minLength`, `maxLength`, `minItems`, `maxItems`, `anyOf`). Um esquema que usa outra coisa é recusado no envio, com a palavra-chave não suportada no erro. Sem dependência nova. Tamanho máximo do esquema e do valor: 256 KiB.
- `submit_output` tem de funcionar em modo de plano e nos modos que pedem aprovação: é uma ferramenta do motor, pré-aprovada como `ask` e `send`.

*Contrato.* `RequestRecord` com `kind: 'secret'`; `MessageRecord.outputSchema`; `TurnRecord.output`; `TaskRecord.output`; `FailureKind` com `output`; comando `request.secret`. Versão 0.10.0. `PROTOCOL_VERSION` não sobe. Uma linha em "Pendências do staticCore".

*CLI.* `strelay run` pede o segredo no terminal sem eco, e ganha `--output-schema <arquivo>`, imprimindo o JSON entregue.

**Fora do escopo.** Usar o esquema nativo de saída dos CLIs; segredo como variável de ambiente do processo do agente; guardar segredos entre turnos; esquemas com `$ref`, `oneOf`, `allOf`, `pattern` ou `format`.

**Pronto quando.**
- Teste da ponte e do motor, com adaptador falso: o segredo chega como arquivo e o valor não aparece em nenhum registro, evento, fotografia nem log (o teste procura o valor em tudo o que o motor gravou e emitiu); recusa; prazo do turno; arquivo apagado no fim do turno, no fechamento da sessão, no `stop()` e na subida depois de uma queda; limites; pedido de uma sessão que não é mais a viva.
- Saída estruturada: valor válido gravado; valor inválido recusado com o caminho; segunda chamada; turno sem `output` falha; esquema não suportado recusado no envio; a mensagem com esquema nunca entra no meio de um turno; tarefa com esquema; `submit_output` fora de um turno com esquema.
- `test/server.test.ts`: `request.secret`, `message.send` com `outputSchema`.
- Verificação com agentes reais (tarefas pequenas, `haiku`): nos dois CLIs, um agente pede um segredo, usa o arquivo num comando que confere o tamanho dele sem imprimir o conteúdo, e responde; e um agente entrega um objeto pequeno pelo esquema. Diga o que foi e o que não foi conferido.
- `npm run typecheck`, `npm test` e `npm run build` passam.

*Correções da terceira revisão (2026-12-12),* sobre `825026d`. Os cinco pontos foram reproduzidos com adaptadores e CLIs falsas; cada um tem teste (blocos "what the third review of task 15 found" em `test/engine.test.ts` e `test/state.test.ts`), e todos falham em `825026d`. Cada regra foi fechada num ponto só:

- **Regra A (depois de uma falha, nada além do encerramento).** Efeitos: `later` e o fim de `batch` olham `engine.failure` a cada passo; a partir dela, o que sobra é descartado, menos o que solta quem espera (rejeições). Os agentes removidos cujo turno e processo o lote ainda ia encerrar ficam em `departed`, e o `stop()` cuida deles com os outros. Promessas: toda promessa de um método público (`ask`, também pela ponte; `dispatch`; `cancelTask` e `task_cancel`) passa por `answer`, que rejeita com o `StateFailure` uma resolução que chega depois de uma falha. Saiu a marca `unsaved` da rodada anterior, que só cobria um caminho. Itens 1 e 2.
- **Regra B (a remoção encerra tudo o que é do agente).** `removeOne` tira da fila também as mensagens a caminho de um turno (com `steer` pendente): elas ficam `dropped` no lote da remoção, a espera de quem mandou é solta ali, e a resposta do adaptador que chega depois não grava nada. Item 3. *Mudança na tarefa 12/11:* antes, uma mensagem a caminho de um turno abandonado pela remoção era dada como entregue (entrega incerta); agora a remoção a descarta. O teste da tarefa 11 com anexos foi ajustado (o anexo continua guardado e legível).
- **Regra C (o primeiro desfecho decidido vence).** O turno guarda a primeira decisão (`decide`): o pedido de interrupção (fraca: uma resposta que ainda chega vence), o cancelamento da tarefa e o abandono (fortes). O fim do turno, a remoção e a parada leem dela (`outcome`), e a remoção grava o turno com esse desfecho; quem espera recebe a explicação do mesmo resultado. Saíram as correções espalhadas do fim do turno (`grace`, `cancelled`, "parado antes de abrir"). Item 4.
- **Item 5.** O modo da sessão do pai conta para os filhos desde que o contexto dela existe (inclusive durante `adapter.open()`), e toda mudança dele atualiza no mesmo `commit` o registro dos descendentes: `onStatus` (já fazia), `onCapabilities`, `agent.update`, `ExitPlanMode` e o fechamento da sessão (o status dela deixa de contar).

*Merge da `main` com a tarefa 11 (anexos, 0.9.0),* depois da terceira revisão. Conflitos em `engine.ts` (quinze trechos), `types.ts`, `protocol.ts`, `render.ts`, `version.ts`, `server.test.ts`, README, TASKS e `package*.json`, todos de acréscimos dos dois lados. Decisões: o `handOver` desta tarefa (entregar ao turno uma mensagem já na fila) virou `steerIn`, porque a 11 criou um `handOver` para os anexos; `steer` e `enqueue` usam o `commitMessage` da 11 (que leva as mudanças internas dos anexos) e o `place` desta tarefa; o lote (`batch`) junta também as mudanças internas (`write` com `internal`); `takeIn` grava mensagem, item (o `also` da 11) e `delivered` das tarefas num `commit` só; o `isCommand` da 11 com a exclusão das tarefas. Tarefas e avisos continuam só texto: `delegate` e `task.start` recusam `attachments`, e o aviso não leva nenhum (testes). A versão desta tarefa passa a 0.10.0. A pedido, `ask`, `submit` e `dispatch` recusam um `mode` que não é um dos quatro (um objeto de opções na posição do modo era aceito em silêncio).

*Correções da quarta revisão (2026-12-12),* sobre `6fea100`. Os seis pontos foram reproduzidos; cada um tem teste (blocos "what the fourth review of task 15 found" em `test/engine.test.ts` e `test/state.test.ts`, e um em `test/bridge.test.ts` e em `test/server.test.ts`), todos falhando em `6fea100` menos o que confere o caso sem evento `steered` (uma gravação só, no fim do turno), que já passava e fica de guarda.

1. **Pedidos pendentes sempre soltos.** A resposta de fim de turno a um pedido expirado (aprovação: recusa; pergunta: sem respostas) é um passo de `later` que roda sempre, também depois de uma falha de gravação: o adaptador nunca fica esperando.
2. **`sessionId` do resultado.** O desfecho decidido (`outcome`) e o do abandono levam o `sessionId` que o adaptador deu no resultado; o fim do turno o guarda no turno e no agente em todo desfecho, como antes.
3. **O aceite de um `steer` numa gravação só.** Se o evento `steered` vem primeiro, a mensagem, o `delivered` e o item saem juntos ali (já era assim). Se a promessa de `steer()` vem primeiro, nada é gravado: a gravação espera o evento (então com o item) ou, se ele nunca vem, o fim do turno (sem item, a regra da tarefa 12). O fim do turno espera a decisão do adaptador (`decided`), não a gravação. *Consequência:* `dispatch` (e `message.send`) num `steer` aceito responde quando o agente lê a mensagem ou quando o turno termina, não mais quando o adaptador aceita; a recusa continua respondendo na hora. Quatro testes anteriores (tarefas 11 e 12) passaram a esperar a resposta depois de o turno terminar; o do Claude que interrompe com a mensagem aceita e não lida confere a aceitação pela decisão do adaptador, porque o registro só diz `steered` quando o CLI lê.
4. **Modo publicado do filho quando a sessão do pai deixa de valer.** A abertura que falha grava as mudanças dos descendentes junto com a limpeza do contexto; o processo que sai sozinho entre turnos fecha a sessão na hora (`track`), e o fechamento já gravava as dos descendentes. Ociosidade e `close` passam pelo fechamento.
5. **Ponte estrita.** Os esquemas das seis ferramentas são `z.object(...).strict()`: um argumento desconhecido é recusado (o SDK devolve o erro de validação), não descartado.
6. **`null` não é padrão.** `dispatch` só põe `ask`/`queue` quando o campo está ausente; `null` chega à conferência e é recusado (`not null`), também pelo servidor, que deixou de trocar `null` pelo padrão.

---

## 20. Segundo plano: agendamento, continuação após reinício, trabalho que sobrevive ao turno e compactação automática

**Problema.** O motor só faz algo quando alguém manda uma mensagem. Não há como pedir "rode isto todo dia às 9h" ou "me acorde em dez minutos"; um turno cortado por um reinício fica interrompido até alguém mandar "continue"; um agente que deixou um comando rodando em segundo plano tem o processo fechado por ociosidade aos dez minutos, e o comando morre junto; e uma conversa cresce até o CLI compactar na hora que ele quiser, no meio do trabalho.

**No T3** (commit c7c6075; levantamento em `notes/levantamento-t3.md`, seções 8 e 9).
- *Agendamento*: `ScheduledTask` com agendas `interval` (mínimo 60 s), `fixed_time` (hora e dias da semana, no fuso do servidor) e `once`; a mensagem leva uma nota dizendo que veio de uma tarefa agendada, não do usuário; modos `continue` (mesma conversa) e `fresh_session`; `nextRunAt` nunca conta antes de `lastRunAt` (relógio que volta não reexecuta); um horário fixo perdido ainda roda se estiver dentro de uma tolerância; um prompt agendado cujo início derruba o servidor é reenviado no máximo 3 vezes. Os agentes agendam por ferramentas (`schedule_task` e afins).
- *Continuação após reinício* (`RestartContinuation.ts`): o servidor manda ao agente "Continue where you left off. Your last turn was cut short, so a command or other action it started may have finished or may still be running. Before you repeat one that changes state, confirm it did not take effect and is not still running; if you cannot tell, say so instead of repeating it.", com teto de 3 em 5 minutos, e não continua um turno que esperava um pedido, nem um que o usuário mandou parar.
- *Trabalho em segundo plano*: o adaptador informa as tarefas vivas (`pendingBackgroundTasks`), e a sessão não é fechada por ociosidade enquanto houver uma (com teto de 4 horas). A regra de `03_providers.md`: "report pending background work so idle cleanup does not kill the session".
- *Compactação*: além do `/compact` por comando, o T3 compacta quando a thread fica ociosa antes de o cache de prompt expirar, só no Claude e acima de 100 mil tokens.
- Não copiamos: webhooks, `gateScript`, criação de thread por execução, a compactação preparada numa cópia da sessão, a janela pelo cache de prompt, `t3_background_wait`.

**A levantar nos CLIs antes de implementar** (anote aqui o que achar e em que versão).
- Claude Code em `stream-json`: o que sai quando o agente põe um comando em segundo plano (linhas `system` com `task_started`, `task_progress`, `task_notification`; a ferramenta `Bash` com `run_in_background`); se o término de uma tarefa em segundo plano, com o turno já encerrado, faz o CLI começar trabalho sozinho (um `result` novo sem mensagem do usuário) e como o adaptador de hoje trata isso; o que acontece com a tarefa quando o processo fecha.
- Codex: `thread/backgroundTerminals/list` e `terminate` nos tipos experimentais; o que o `app-server` informa de um comando que continua depois do turno.

**O que fazer.** São quatro partes independentes; faça e confirme uma de cada vez, nesta ordem.

*1. Mensagens agendadas*
- Registro novo `schedule`: `{ id, agent, text, when, fresh?, enabled, nextRunAt?, lastRunAt?, lastStatus?: 'started' | 'skipped' | 'failed', lastError?, runs, createdBy }`. `when` é `{ type: 'once', at }` (instante), `{ type: 'interval', everyMs }` (mínimo 60 000) ou `{ type: 'daily', time: 'HH:MM', weekdays?: number[] }` (fuso da máquina).
- Quando vence, o motor entrega `text` ao agente como uma mensagem nova (`kind` novo: `scheduled`, `from` igual a `schedule`), com uma linha no cabeçalho dizendo que veio de um agendamento, não do usuário digitando. Vai para a fila como qualquer mensagem (nunca entra no meio de um turno, nunca roda como comando, não leva anexos). Com `fresh`, a conversa do agente é reiniciada antes (`resetSession`). Se o agente não existe mais ou está removido, a execução é `skipped` e o agendamento `once` é desligado.
- Regras de tempo: `nextRunAt` nunca é anterior a `lastRunAt`; depois de o motor ficar parado, um `once` vencido roda na subida, um `interval` roda uma vez (não uma por período perdido), um `daily` perdido roda se o horário passou há menos de uma hora, senão espera o próximo. O relógio é injetável para os testes.
- Um agendamento cuja mensagem não consegue começar (motor falha ao gravar, agente recusado) não entra em laço: três falhas seguidas o desligam, com `lastError`.
- O temporizador é um só, para o próximo vencimento de todos os agendamentos, no registro de temporizadores do motor; nada roda depois de `stop()`.
- Host: `schedule.add`, `schedule.update`, `schedule.remove`, `schedule.run` (roda agora) no servidor, e os métodos do `Engine`. `Snapshot.schedules`, evento `schedule`.
- Agentes: ferramenta nova na ponte, `schedule_message { text, inSeconds?, at? }`, que cria um `once` para o próprio agente (é o "me acorde depois"), e `list_schedules` / `cancel_schedule` só dos que ele criou. Um agente não cria agendamento recorrente nem para outro agente. Limite de agendamentos vivos por agente (16).
- Remover um agente remove os agendamentos dele, no mesmo `commit`.

*2. Continuação depois de um reinício*
- `engine.recovered` já lista os turnos cortados. Novo: `engine.continueInterrupted(agent?)` e o comando `turn.continue { agent }`, que mandam ao agente a mensagem de continuação (o texto do T3, em inglês, como mensagem `kind: 'continuation'`, `from: 'engine'`), ligada ao turno cortado.
- Opção do motor `autoContinue` (padrão `false`): na subida, continua sozinho cada turno cortado. Não continua: um turno que esperava um pedido (aprovação, pergunta, segredo) quando caiu; um turno que tinha uma interrupção pedida; um agente removido; uma tarefa cujo delegante não existe mais.
- Teto: no máximo 3 continuações de um mesmo turno original em 5 minutos (uma continuação que também é cortada conta), para um turno que derruba o motor não rodar para sempre. O contador é gravado.

*3. Trabalho que sobrevive ao turno*
- O adaptador informa as tarefas em segundo plano vivas do agente: `SessionInput.onBackground?(lista)`, com `{ id, kind: 'command' | 'subagent' | 'other', description? }`. Capacidade `background`. O que o CLI informar que cabe nisso, e só isso (não invente a partir da saída de comandos).
- `AgentStatus.background` com a lista. Enquanto ela não está vazia, o motor não fecha o processo por ociosidade, até um teto (`backgroundIdleMaxMs`, padrão 4 horas). Fechar a sessão por outro motivo (`agent.update`, `stop()`, remoção) mata as tarefas, e isso fica dito.
- Se o CLI começa trabalho sozinho depois de uma tarefa terminar (levante), o adaptador não pode perder nem misturar isso com o turno seguinte: decida, pelo que a sonda mostrar, entre tratar como um turno iniciado pelo CLI (um turno novo, com uma mensagem `kind: 'background'` criada pelo motor para ser a origem dele) ou ignorar com um aviso. Anote a decisão.

*4. Compactação automática*
- Opção por agente `autoCompact?: number` (fração de 0,5 a 0,95 da janela de contexto; ausente quer dizer desligado). Quando um turno termina, o agente não tem nada na fila e `status.context.usedTokens / maxTokens` passou da fração, o motor enfileira um `/compact` (o comando do agente, pelo caminho que já existe), marcado como automático. Só para adaptadores que têm o comando; nunca dois seguidos; nunca com um pedido pendente; não conta para `maxTurns`.
- O cliente vê pelo `notice` de compactação que já existe (tarefa 10).

*Contrato.* Os registros e eventos novos, os tipos de mensagem novos (`scheduled`, `continuation`, `background`), os comandos, as capacidades. Versão a seguinte à que estiver na `main` no merge final. `PROTOCOL_VERSION` não sobe. Uma linha em "Pendências do staticCore".

*CLI.* `strelay run --continue` (continua o que foi cortado, em vez de mandar uma mensagem nova). Os agendamentos valem no `strelay serve`, que fica de pé.

**Fora do escopo.** Webhooks; script de condição antes de rodar; agendamento que cria agente; espera declarada pelo agente (`background_wait`); compactar pela expiração do cache de prompt; continuar um turno que esperava pedido.

**Pronto quando.**
- Agendamento, com adaptador falso e relógio injetado: os três tipos de `when`; motor parado e religado em cada caso; relógio que volta; `fresh`; agente removido; três falhas desligam; `schedule.run`; as ferramentas da ponte e os limites; nada depois de `stop()`; recuperação do estado.
- Continuação: manual e automática; cada caso em que não continua; o teto de 3 em 5 minutos, inclusive atravessando reinícios (`test/state.test.ts`, com o processo filho morto).
- Segundo plano: as CLIs falsas informam tarefas; o processo não fecha por ociosidade com tarefa viva e fecha no teto; o status; o caso do trabalho iniciado pelo CLI, conforme a decisão.
- Compactação: enfileira acima da fração e só nas condições; nunca dois seguidos.
- Servidor: os comandos novos.
- Verificação com agentes reais (tarefas pequenas, `haiku`): um `once` para daqui a alguns segundos entrega a mensagem e o agente responde; um agente usa `schedule_message` para se acordar; um turno cortado matando o processo do motor é continuado na subida com `autoContinue`; no Claude, um comando em segundo plano aparece em `status.background`. Diga o que foi e o que não foi conferido.
- `npm run typecheck`, `npm test` e `npm run build` passam.

---

## 21. Servidores MCP e ferramentas por agente

**Problema.** Que servidores MCP um agente tem depende do que está configurado no CLI do usuário, fora do motor. O motor só oferece dois atalhos, um por CLI: `isolated` no Claude (só o servidor do motor) e chaves `mcp_servers.*` em `config` no Codex. Um cliente não consegue dar a um agente um servidor MCP sem conhecer o formato de cada CLI, não vê se o servidor subiu, e não consegue desligar uma ferramenta para um agente só.

**No T3** (commit c7c6075; levantamento em `notes/levantamento-t3.md`, seções 4 e 6). O T3 injeta o seu servidor MCP em cada sessão e deixa os servidores do usuário ao lado, sem pré-aprovação; tem ferramentas para ler e mudar os servidores MCP oferecidos aos agentes, por ambiente ou por projeto (`t3_mcp_servers_read`, `t3_mcp_server_update`), e `thread.tool-overrides.set` para ligar e desligar ferramentas por thread. Os segredos de cabeçalhos e variáveis de ambiente vêm de provedores de segredo, não ficam no estado. Não copiamos: configuração por ambiente e por projeto (não há projetos ainda: tarefa 18), provedores de segredo, login OAuth de servidores MCP.

**A levantar nos CLIs antes de implementar** (anote aqui o que achar e em que versão).
- Claude Code: o formato do arquivo de `--mcp-config` para servidores `stdio` e `http` (o adaptador já escreve um, para o servidor do motor); o que a linha `init` diz dos servidores (`mcp_servers` com estado); como desligar ferramentas (`--disallowedTools` com nomes `mcp__servidor__ferramenta` e com o servidor inteiro); o que acontece com um servidor que não sobe.
- Codex: as chaves de `mcp_servers.<nome>` nos tipos e na documentação da versão instalada (`command`, `args`, `env`, `url`, `http_headers`, `enabled_tools`, `disabled_tools`, `startup_timeout_sec`); a notificação `mcpServer/startupStatus/updated`; `mcpServerStatus/list`.

**O que fazer.**

*Servidores por agente*
- `McpServer` em `src/types.ts`: `{ type: 'stdio', command, args?, env? }` ou `{ type: 'http', url, headers? }`. Os valores de `env` e `headers` são um texto ou `{ fromEnv: 'NOME' }`, que o motor resolve na variável de ambiente do processo dele na hora de abrir a sessão: é o jeito de passar um token sem gravá-lo no estado. Um valor em texto é gravado como veio; o README diz isso com todas as letras.
- O agente ganha `mcpServers?: Record<nome, McpServer>` e `userMcp?: boolean` (padrão `true`: os servidores que o usuário configurou no CLI também valem, como hoje; `false`: só os listados e o do motor). Entram em `agent.add`, `agent.update`, no config da CLI e no registro. `isolated` no Claude continua existindo e equivale a `userMcp: false`.
- Capacidade nova `mcp: { stdio: boolean, http: boolean, userMcp: boolean }`. Um servidor de um tipo que o adaptador não declara faz o agente ser recusado (`checkSpec`), com mensagem clara.
- Tradução: no Claude, os servidores entram no arquivo de `--mcp-config` que o adaptador já escreve por sessão (com `--strict-mcp-config` quando `userMcp` é `false`); no Codex, viram chaves `mcp_servers.<nome>.*` da configuração enviada.
- O nome do servidor do motor continua reservado (tarefa 13). Nomes de servidor: letras, números, `_` e `-`.
- Um agente filho (tarefa 15) usa os servidores do pai, como usa os modos: `mcpServers` e `userMcp` de um filho derivam do pai, e `agent.update` num filho não os aceita.
- A troca vale a partir do próximo turno, pelo caminho de `agent.update` (reabre o processo).

*Ferramentas*
- O agente ganha `tools?: { deny?: string[] }`: nomes de ferramenta a desligar, no nome que o CLI usa, ou `mcp:<servidor>` para um servidor inteiro, ou `mcp:<servidor>:<ferramenta>`. As ferramentas do motor (`ask`, `send`, `list_agents` e as demais da ponte) não podem ser desligadas por aqui.
- Capacidade `toolDeny: boolean`. No Claude, vira `--disallowedTools`; no Codex, `disabled_tools` do servidor (só para ferramentas MCP; uma ferramenta nativa do Codex na lista é recusada pelo `checkSpec`, com a explicação).
- Com `mode` ou plano (tarefa 13), `tools.deny` é permitido: só restringe. As conferências de argumentos de permissão continuam valendo, e a tradução de `mcpServers` e `tools` não pode ser contradita por `extraArgs` ou `config` (os argumentos e chaves correspondentes entram na lista dos recusados quando `mcpServers` ou `tools` são dados).

*Estado dos servidores*
- `AgentStatus` ganha `mcp?: Array<{ name, status: 'starting' | 'ready' | 'failed', error? }>`, com o que o CLI informa (a linha `init` do Claude; `mcpServer/startupStatus/updated` no Codex). Só os servidores, não a lista de ferramentas.
- Um servidor que falha ao subir não falha o turno (é o comportamento dos CLIs); o cliente vê pelo status.

*Segurança, a dizer no README.* Um servidor `stdio` é um comando que roda na máquina com os direitos do usuário: `agent.add` e `agent.update` com `mcpServers` são tão poderosos quanto rodar um programa. O motor não confere o comando. Um agente não cria nem muda servidores (não há ferramenta na ponte para isso), e um filho só herda.

*Contrato.* `McpServer`, os campos novos do agente e do status, as capacidades. Versão a seguinte à que estiver na `main` no merge final. `PROTOCOL_VERSION` não sobe. Uma linha em "Pendências do staticCore".

**Fora do escopo.** Servidores por projeto ou globais do motor; ferramentas para um agente configurar servidores; login OAuth de servidores; lista de ferramentas de cada servidor; aprovar por servidor.

**Pronto quando.**
- CLIs falsas e testes: o arquivo e as chaves enviados em cada adaptador, para `stdio` e `http`, com `userMcp` verdadeiro e falso; `{ fromEnv }` resolvido na abertura e nunca gravado em registro, evento nem log (o teste procura o valor em tudo, como no teste de segredos da tarefa 19, se ela já estiver na `main`); variável ausente (o turno falha com explicação, sem abrir processo); nomes inválidos e o nome reservado; tipo não declarado; `tools.deny` em cada forma; a recusa de `extraArgs` e `config` que contradizem; o status dos servidores; filho herdando; `agent.update` trocando servidores e mantendo a conversa.
- `test/server.test.ts` (ou arquivo novo): `agent.add` e `agent.update` com os campos novos; `auth` anuncia as capacidades.
- Verificação com agentes reais (tarefas pequenas, `haiku`): nos dois CLIs, um servidor MCP `stdio` de teste, escrito para a verificação (uma ferramenta que devolve uma palavra fixa), é chamado pelo agente; com a ferramenta em `tools.deny`, não é; o status mostra `ready`. Diga o que foi e o que não foi conferido.
- `npm run typecheck`, `npm test` e `npm run build` passam.

---

## 24. Endurecimento: defeitos anteriores achados nas revisões

**Problema.** As revisões das tarefas 9 a 14 reproduziram, com CLIs e adaptadores falsos, defeitos que já existiam na `main` antes da tarefa em revisão e que ela não agravou. Eles não bloquearam o merge; ficam aqui para serem corrigidos juntos. Quem revisar uma tarefa e achar outro deste tipo acrescenta à lista.

**Lista** (achados na décima revisão da tarefa 13, em 2026-12-12; os números de linha são do commit b5e5d6f).
- **Codex: uma aprovação pode ser enviada depois de `close()`.** Aprovando e chamando `engine.stop()` no mesmo callback, a CLI falsa recebe `accept` depois do fechamento (`src/adapters/codex.ts` ~777 e ~1308). No Claude isso foi fechado pela regra da tarefa 13 (toda resposta passa por uma função que confere a sessão e o turno); falta o mesmo fechamento no Codex para a sessão encerrada.
- **Codex: um pedido do formato antigo emitido depois de `turn/completed` ainda chega ao host se a resposta a `turn/start` está pendente** (`src/adapters/codex.ts` ~759 e ~826). Com a conclusão e o pedido na mesma escrita, o host vê o pedido de um turno que já acabou; a resposta vale só para aquela ocorrência.
- **Claude: um `result` atrasado encerra o turno seguinte e restaura a conversa antiga.** Começando um turno logo depois de `/clear`, o `result` atrasado da conversa anterior é tomado como o do turno novo: o turno devolve a resposta velha e o id volta ao antigo (`src/adapters/claude.ts` ~698 e ~886). O adaptador trata todo `result` que chega com turno em andamento como desse turno; falta um critério que distinga o atrasado (por exemplo, pelos `user_message_uuids` que o `result` traz, já usados na tarefa 12).
- **Motor: uma pergunta da ponte pode ser registrada no turno seguinte.** Com `onUserAsk` pausado até o próximo turno da mesma sessão começar, o registro do pedido leva o id do segundo turno (`src/engine.ts` ~757 e ~1103). O pedido tem de ficar preso ao turno em que a ferramenta `ask` foi chamada, ou expirar com ele.
- **Motor: o `setImmediate` do cancelamento de uma aprovação fica fora do registro de temporizadores** (achado na quinta revisão da tarefa 14, sobre `c3019cc`; `src/engine.ts`, em `resolveApproval`). A decisão `cancel` agenda `setImmediate(() => this.interrupt(agente))` para depois de o adaptador passar a recusa adiante. Se `stop()` vem logo depois, o callback roda um ciclo depois de `stop()` resolver; não chama o adaptador (o motor está parado e o agente não tem turno), mas é trabalho do motor depois do fim. Deixado para cá: trocar por um temporizador do registro muda a ordem em relação ao I/O, e a garantia de "nada depois do `stop()`" pede guardar e cancelar o `Immediate` como os temporizadores.
- **Motor: a interrupção agendada por `cancel` pode atingir o turno seguinte do mesmo agente** (achado na revisão da tarefa 24, sobre 166153b; anterior a ela, `src/engine.ts`, em `resolveApproval`). O `Immediate` chamava `interrupt(agente)`, que interrompe o turno corrente, qualquer que seja. Com um adaptador que encerra o turno ao receber a recusa (como o Claude faz com `interrupt`) e uma mensagem na fila, o turno seguinte começa antes de o `Immediate` rodar e é ele que recebe a interrupção.

**Pronto quando.** Cada item tem um teste que falha antes da correção, e `npm run typecheck`, `npm test` e `npm run build` passam.

**Feita em 2026-12-12.** Os cinco itens se reproduziam na `main` de 38482c2; cada um tem teste em `test/hardening.test.ts` que falhava antes da correção (conferido rodando os testes novos sobre o código antigo) e passa depois. Não muda o contrato: versão 0.7.0, `PROTOCOL_VERSION` igual.
- *Codex, aprovação depois de `close()`.* `close()` marca a sessão como não viva antes de matar o processo, e a leitura de um pedido do CLI não responde nada com a sessão fechada (nem a recusa imediata); a função única de resposta já conferia `alive`, que agora cobre o fechamento, como o `shut` do Claude. Testes: aprovar (`accept` e `decline`) e chamar `engine.stop()` no mesmo ouvinte, e, direto no adaptador, o host decidir depois de chamar `close()`; a CLI falsa ganhou `--answer-log=<arquivo>` para todas as respostas (antes só as dos pedidos a partir de 1000).
- *Codex, pedido depois de `turn/completed` com a resposta a `turn/start` pendente.* Um pedido que chega com o turno ainda não confirmado e com um `turn/completed` já guardado entre os eventos adiantados é recusado sem ir ao host se nomeia o turno que terminou ou não nomeia turno (forma antiga, elicitação com `turnId: null`). Não se sabe ainda se o turno que terminou é o corrente; se for, o pedido não pode ser dele; se for outro (um `/goal`), um pedido sem `turnId` pode ser do corrente e é recusado assim mesmo. Esse é o limite escolhido: reter o pedido até a resposta poderia travar o Codex, que pode esperar a resposta ao pedido para responder `turn/start` (tarefa 13), e uma recusa nunca concede nada. Um pedido que nomeia outro turno, ou que chega antes de qualquer `turn/completed`, segue a regra da tarefa 13 (vai ao host como não confirmado). CLI falsa: `unanswered-done-then-legacy`, `unanswered-done-then-req` (pedido depois do fim, na mesma escrita) e `unanswered-legacy-then-done` (pedido antes do fim, na mesma escrita: vai ao host com `turnUnconfirmed` e expira quando a resposta chega e o turno termina).
- *Claude, `result` atrasado.* Levantado no Claude Code 2.1.346 com uma sonda (`haiku`, prompts de uma palavra): todo `result` traz `user_message_uuid` e `user_message_uuids` com o `uuid` da mensagem que respondeu, inclusive o do `/clear` (que vem com `local_command` e já com o `session_id` novo); o `result` não traz outro campo que diga a mensagem (`uuid` é o da própria linha; `session_id` não serve, porque o `result` do `/clear` também traz um id diferente do corrente). O turno do adaptador guarda o `uuid` do prompt; um `result` que nomeia mensagens e nenhuma é do turno (o prompt ou uma mensagem direcionada a ele) é ignorado inteiro, antes da troca de conversa: não encerra o turno nem muda o `sessionId`. O custo dele fica no total acumulado do CLI e entra na diferença do `result` seguinte. Limite: um `result` sem nomes (CLI antigo, ou sem `msg_lifecycle_v1`) não dá para distinguir e continua contando como do turno. A CLI falsa manda o `result` atrasado com o uuid do turno anterior ao `/clear`, 30 ms depois (`--late-old-result`) ou na mesma escrita que o `init` do turno seguinte, antes ou depois dele (`--late-old-result=before-init|after-init`). Conferido de verdade, pelo motor com o Claude real (`haiku`): um turno, `/clear` com um turno já na fila atrás dele, e mais um; os três turnos responderam o que deviam e na conversa nova. O cenário do `result` atrasado em si não foi reproduzido no CLI real: não há como provocá-lo à vontade.
- *Motor, pergunta da ponte no turno seguinte.* O `ask` ao usuário guarda o turno em curso da sessão quando é chamado, e `askUser` só abre o pedido se esse ainda é o turno da sessão; senão resolve com `undefined`, sem registro. O caminho de `requestUserInput` do adaptador continua usando o turno corrente. Teste: `onUserAsk` pausado até o turno seguinte da mesma sessão começar; e um que mostra que a pergunta dentro do turno continua registrada nele.
- *Motor, `setImmediate` do `cancel`.* O `Immediate` da interrupção que segue uma recusa `cancel` entra num registro próprio, ao lado dos temporizadores, e `stop()` o cancela no fim, junto com eles. A ordem não muda: ainda é `setImmediate`, depois de a recusa ser entregue ao adaptador. Testes: nada chama `interrupt` depois de `stop()` resolver (o teste marca a resolução no próprio `then` do `stop()`, não quando volta a rodar); e, sem `stop()`, o adaptador recebe a decisão antes da interrupção.
- *Revisão.* A primeira versão do item do Codex tomava qualquer `turn/completed` entre os adiantados como o possível fim do turno corrente, e recusava um pedido legítimo sem `turnId` quando a fila trazia o fim atrasado de um turno já encerrado e conhecido (em `stale`) ou o de outra thread (na `main`, esses pedidos chegavam ao host). Agora só conta o `turn/completed` desta thread de um turno que o adaptador ainda não classifica (o caso do `/goal`). CLI falsa: `stale-then-legacy` e `foreign-then-legacy` (o pedido chega ao host e é aprovado) e `goal-then-legacy` (continua recusado).
- *Motor, interrupção do `cancel` no turno seguinte* (acrescentado à lista na revisão). O `Immediate` guarda o turno do pedido e só interrompe se ele ainda é o turno corrente do agente, do mesmo agente, e não está terminando; senão não faz nada. Teste: adaptador que encerra o turno ao receber a recusa, com uma mensagem na fila; o turno seguinte começa e não é interrompido.
- Nenhum outro defeito do mesmo tipo apareceu nos trechos mexidos.

---

## 18. Projetos, worktrees e checkpoints

**Problema.** Hoje um agente tem uma `cwd`. Falta cadastrar vários projetos num servidor, preparar um checkout separado a partir de um commit, mover um agente para esse checkout e consultar ou recuperar os arquivos de um turno. A tarefa 14 já guarda a conversa do CLI e seus turnos. O vínculo com a pasta de trabalho entra nesta tarefa.

**No T3** (clone `c7c6075c`, levantamento, seção 2).

- O projeto tem id, título, `workspaceRoot`, scripts e, opcionalmente, pastas rastreadas. `ProjectService.create` normaliza a raiz e `planProjectCommand` verifica conflito com outro projeto ativo. `ProjectSetupScriptRunner.runForThread` resolve o script do projeto e o inicia no worktree, com acompanhamento de saída e conclusão quando pedido. `packages/contracts/src/orchestrationProject.ts`, `apps/server/src/project/ProjectService.ts`, `apps/server/src/orchestration-v2/ProjectCommands.ts`, `apps/server/src/project/ProjectSetupScriptRunner.ts`.
- `ThreadLaunchService.prepareRun` e `prepareInBackground` preparam a raiz, um worktree existente ou um worktree novo. Há preparação de base remota quando solicitada, branch nova, submódulos e setup. O lançamento tenta limpar o que criou em caso de falha e confere se o checkout passou a ser compartilhado antes de removê-lo. `GitVcsDriverCore.createWorktree` e `removeWorktree` executam Git. A exclusão da thread deixa o checkout para a rotina separada de armazenamento. `StorageCleanup.sweep` avalia worktrees elegíveis e limpa refs de checkpoints. `apps/server/src/orchestration-v2/ThreadLaunchService.ts`, `apps/server/src/vcs/GitVcsDriverCore.ts`, `apps/server/src/storageCleanup.ts`.
- O movimento local passa por `ThreadWorkspaceService.moveWorkspace` e `thread.workspace.move`, que confere o vínculo esperado. O `WorktreeMcpService.handoff` prepara um worktree a partir da base, confere novamente a thread e troca o vínculo. A troca desanexa a sessão ativa e pode enfileirar um prompt de continuação no mesmo comando. Esse handoff é local. O handoff entre máquinas tem código próprio. `apps/server/src/project/ThreadWorkspaceService.ts`, `apps/server/src/mcp/WorktreeMcpService.ts`, `apps/server/src/peer/handoff/ThreadHandoff.ts`.
- `CheckpointService.captureBaseline` e `CheckpointCaptureService.execute` montam a base e a captura de fim da run, associadas a um escopo. O driver usa um índice Git separado e guarda commits de captura em refs internas por escopo e ordinal. O efeito final pode concluir depois do provedor. `CheckpointDiffQuery.getTurnDiff` resolve a faixa de commits e pede patch ou numstat a `diffCheckpoints`. `CheckpointRollbackService.execute` coordena a volta da conversa com a restauração dos arquivos. `CheckpointService.restore` guarda uma captura prévia, tenta repô-la em caso de falha e conserva a cópia se a reposição também falhar. `docs/internals/01_architecture.md`, `apps/server/src/orchestration-v2/CheckpointCaptureService.ts`, `apps/server/src/orchestration-v2/CheckpointService.ts`, `apps/server/src/vcs/GitVcsDriver.ts`, `apps/server/src/checkpointing/CheckpointDiffQuery.ts`, `apps/server/src/orchestration-v2/CheckpointRollbackService.ts`.

**O que fazer.** Três partes. Os nomes abaixo são os propostos para a biblioteca e o servidor.

### 1. Projetos e pasta do agente

```ts
interface SetupCommand {
  command: string;
  args?: string[];
}

interface ProjectRecord {
  id: string;
  title: string;
  root: string;
  setup?: SetupCommand;
  removed?: true;
}

interface AgentWorkspace {
  projectId: string;
  worktreeId?: string;
}
```

- `project.add { root, title?, setup? }` (`engine.addProject(input)`), `project.update { id, title?, setup? }` (`updateProject(id, patch)`, `setup: null` limpa) e `project.remove { id }` (`removeProject(id)`) devolvem `{ project }`. A raiz já deve existir e corresponder a uma pasta. O servidor resolve caminhos relativos contra `baseDir` e a biblioteca contra a pasta corrente. Valide e guarde o caminho absoluto canônico. Recuse outra raiz ativa equivalente, incluindo alias por junção ou symlink. Título padrão é o nome da pasta. Raiz e id ficam fixos após o cadastro. Pastas sem Git servem como diretório de agentes.
- `AgentSpec`, `AgentDefinition` e `AgentRecord` ganham `workspace?: AgentWorkspace`. Em `agent.add` o vínculo explícito é só com uma raiz cadastrada, e é incompatível com `cwd` explícita. Em `agent.restore` e na recriação do `serve`, use o vínculo gravado. Recriar um nome conhecido com `agent.add` conserva seu vínculo se o pedido o omitir. O servidor e a CLI só aplicam o valor padrão de `cwd` a agentes avulsos. Uma `cwd` explicitamente diferente da pasta vinculada é recusada, com indicação de `agent.moveWorkspace`. `AgentRecord.cwd` continua sendo a pasta efetiva. Ao validar uma sessão, resolva a pasta pelo vínculo antes de usar a definição persistida de `cwd`. `SessionInput.cwd` continua sendo a entrada do adaptador.
- `agent.moveWorkspace { name, expected, target }` (`moveAgentWorkspace(name, expected, target)`) devolve `{ agent }`. `expected` e `target` usam `AgentWorkspace | { cwd: string }`, com `{ cwd }` para o estado avulso. Compare também a pasta esperada de um agente avulso. O motor confere o vínculo esperado, inclusive no fim da operação. Aplique a um agente sem turno, mensagens na fila ou tarefa filha ativa. Permita a um agente removido ou conhecido só pelo estado liberar seu vínculo sem restaurá-lo. Reserve o agente antes da espera, recuse novos envios e mudanças de sessão concorrentes e feche o processo antigo. Só troque a pasta quando a saída estiver confirmada, se houve processo. A diferença de vínculo sem diferença de pasta dispensa fechar a sessão. O commit guarda juntos a pasta efetiva, o vínculo e a transição da conversa. A próxima mensagem abre a sessão na pasta nova.
- Numa troca de pasta efetiva, o próximo turno começa uma conversa nova. Use as regras de `session.reset` para preservar histórico e limpar contexto e bifurcação pendente. Uma mudança só de vínculo, com a mesma pasta canônica, conserva a conversa. Grave `ConversationRecord.cwd?: string` quando o CLI informar uma conversa para um agente vinculado. Antes do primeiro movimento, associe a conversa corrente à sua pasta efetiva se a associação ainda não existir. Conversas com pasta registrada só podem ser retomadas ou bifurcadas nessa pasta. Se a pasta de uma conversa antiga for desconhecida, mantenha a regra anterior para agentes avulsos e exija uma pasta registrada para retomá-la por um agente vinculado. Um `agent.fork` originado num worktree gerenciado é recusado neste recorte. Na raiz, a cópia herda o vínculo ao projeto quando o pedido deixa a pasta e o vínculo em aberto. A tarefa 17 pode usar seu mecanismo de contexto portátil quando o handoff puder levar a conversa.
- Projeto removido recebe `removed: true`. Recuse a remoção enquanto um agente, removido inclusive, mantiver seu vínculo ou enquanto houver worktree desse projeto ainda pendente, existente ou em limpeza. A remoção preserva a pasta, o registro e o histórico. O cliente lê a lista no snapshot. A raiz cadastrada que sumiu gera recusa ao abrir a sessão ou fazer uma operação nela. Ao voltar, o agente pode tentar de novo.

### 2. Worktree gerenciado por agente

```ts
interface WorktreeRecord {
  id: string;
  projectId: string;
  path: string;
  baseRef: string;
  baseCommit: string;
  gitCommonDir: string;
  branch: string;
  runSetup?: true;
  status: 'creating' | 'ready' | 'removing' | 'removed' | 'failed';
  error?: string;
  restore?: {
    id: string;
    status: 'applying' | 'completed' | 'failed' | 'interrupted';
    target: { turnId: number; point: 'before' | 'after' };
    backup?: { ref: string; commit: string };
    recoveredBy?: 'restoreBackup' | 'acceptCurrent';
    error?: string;
  };
}
```

- `worktree.create { id, projectId, baseRef?, branch?, runSetup? }` (`createWorktree(input)`) devolve `{ worktree }` quando termina. `id` é um UUID escolhido pelo cliente e pode ser consultado no snapshot após reinício. Repetir o id exige o mesmo pedido e lê o registro existente, inclusive o resultado de uma operação anterior. Use `HEAD` da raiz se a base faltar. Derive a branch padrão do id para que a repetição do pedido compare os mesmos parâmetros. Aceite ref ou commit resolvível localmente, inclusive ref de rastreamento já presente, e fixe o OID antes de criar. Recuse ref vazia ou começando por hífen e valide a branch com `git check-ref-format`. Gere um nome de branch curto quando faltar. Recuse qualquer branch que já exista. A raiz do projeto precisa coincidir com a raiz do checkout Git e ter um commit. Crie em pasta separada e curta sob a área gerenciada do motor, com nome opaco, escopo por `stateId` e caminho escolhido pelo motor. Os arquivos sujos do checkout de origem ficam nele.
- Base, branch, caminho e intenção `creating` ficam gravados antes de chamar `git worktree add`. Por padrão a preparação se limita ao checkout. Com `runSetup: true`, execute o comando cadastrado no worktree e espere sua saída. O comando é do host, em argv, com prazo e saída limitada. Configure `command: 'node'` com os argumentos do script, ou indique um interpretador e seus argumentos quando o script precisar de um. Se a execução foi pedida, exija um setup cadastrado antes de criar. A execução tem os privilégios do processo do relay e só fica disponível pela API da biblioteca ou pelo cliente autenticado. Guarde no registro um motivo curto de falha, sem saída bruta do script. Um setup que falhou preserva o worktree para inspeção. O registro fica `failed` e pode ser limpo pelo comando explícito. Para repetir a criação, use novo id e branch disponível.
- Depois de `ready`, `agent.moveWorkspace` aceita `{ projectId, worktreeId }`. Um worktree gerenciado tem no máximo um agente vinculado no arquivo de estado. Recuse selecionar a pasta dele ou uma subpasta por `cwd` avulsa ou outro cadastro, inclusive por aliases. Confira no Git que o caminho ainda está registrado no repositório esperado antes de abrir a sessão ou escrever. Se o checkout sumiu ou foi reassociado externamente, o turno falha com motivo e o cliente pode mover o agente. A criação implícita de filho por `delegate` em um agente com worktree é recusada. A delegação para um agente já existente continua disponível.
- `worktree.remove { id }` (`removeWorktree(id)`) devolve `{ worktree }`. Só para worktree gerenciado, sem vínculo (um agente removido pode ser movido primeiro). Antes de mexer no disco, espere a saída confirmada de qualquer sessão do motor que tenha usado a pasta e a conclusão de setup, captura ou restauração. Use `git worktree remove` sem `--force`. A branch continua disponível. Worktree sujo, travado ou com metadados divergentes devolve motivo. Se o checkout original e seu registro continuam íntegros, restaure o estado anterior à tentativa. Se o resultado ficou incerto, marque `failed` e preserve a pasta para inspeção. Se o checkout registrado já sumiu, conclua como removido somente quando a entrada e a pasta esperadas estiverem comprovadamente ausentes. Recuse os resíduos ambíguos. Repetir para `removed` devolve o mesmo registro. Remover agente, projeto ou parar o motor preserva os checkouts. A remoção do agente fecha a sessão pelo caminho normal e mantém o vínculo para `agent.restore`.
- Git roda como processo, sem biblioteca nova, com argv explícito, cwd conferida, sem prompt, prazo e limite de saída. Desconsidere `GIT_DIR`, `GIT_WORK_TREE` e `GIT_INDEX_FILE` herdados ao selecionar checkout e índice. Preserve o `GIT_INDEX_FILE` definido pela própria captura. Use execução rastreada para Git e setup e o encerramento de árvore no Windows. Serialize criação e remoção entre worktrees do mesmo repositório e as operações que dependem do conteúdo de um checkout. A abertura da sessão espera as operações do host sobre a pasta. Para mover, limpar ou restaurar arquivos, uma sessão sem confirmação de saída conta como ainda em uso. Após cada espera, confira de novo motor, identidade do agente, vínculo e operação corrente. O mesmo arquivo de estado tem um `Engine` ativo por vez.

### 3. Captura, diff e volta dos arquivos

```ts
type SnapshotPoint =
  | { status: 'pending' }
  | { status: 'ready'; ref: string; commit: string; at: number }
  | { status: 'unavailable'; reason: string };

interface CheckpointRecord {
  id: number; // TurnRecord.id
  agent: string;
  worktreeId: string;
  before: SnapshotPoint;
  after: SnapshotPoint;
}

interface CheckpointDiff {
  patch: string;
  truncated: boolean;
}
```

- Em cada turno de agente vinculado a worktree gerenciado, grave o `CheckpointRecord` com a intenção no início. Capture `before` depois de concluir as operações anteriores e antes de abrir ou reutilizar a sessão para entregar a mensagem. Capture `after` após o fim do trabalho do CLI e das confirmações de `steer`. Vale para `runTurn` e `runCommand`, para turnos bem-sucedidos e para falha ou interrupção com término confirmado. Um turno recusado antes da entrega não tem `after`. Um turno abandonado sem confirmação de término fica com `after: unavailable`, sem fotografar enquanto o processo ainda pode estar escrevendo. Registre cada motivo. Use o id do turno como chave. A pasta e o id do worktree são os da entrada do turno, inclusive se o CLI trocar de conversa no meio.
- Capture o estado visível dos arquivos rastreados e os não rastreados que o Git inclui. Use índice temporário independente, inicializado a partir do índice do checkout, com `git add -A`, `write-tree`, `commit-tree` (identidade própria do relay) e `update-ref` (criação condicional da ref). Cada turno usa refs próprias sob `refs/staticrelay/checkpoints/<stateId>/<worktreeId>/<turnId>/{before,after}`. Guarde só os metadados no SQLite. O índice real, o `HEAD` e a branch do usuário ficam intactos. A pasta temporária do índice fica fora do checkout e é descartada após a saída do Git. Arquivos ignorados e fora do índice ficam de fora. Conteúdo de arquivos segue a representação do Git, com suas regras de atributos e normalização. Se houver conflito de índice ou formato fora do recorte (sparse checkout, gitlinks ou repositórios aninhados), marque a captura como indisponível.
- `TurnRecord` conserva os estados existentes. O resultado do adaptador e seu tempo são decididos antes da captura final. Enquanto captura, o motor segura a fila desse agente e impede `steer`, move e restore. O contador de trabalho mantém `idle()` pendente. Finalize o ponto `after` no mesmo `commit` que entrega o estado terminal do turno, com `endedAt` do fim do trabalho do CLI. Erro ou prazo de captura vira `unavailable` no checkpoint; não troca um sucesso do agente por falha. Uma falha da base pode deixar o ponto final consultável para restore, sem diff do turno. Adote prazo próprio por captura, inclusive antes de enviar a mensagem, sem descontá-lo do prazo do provedor.
- `checkpoint.diff { turnId }` (`diffCheckpoint(turnId)`) devolve `{ diff: CheckpointDiff }`. Compare os OIDs de `before` e `after` no repositório da criação, depois de validar as refs. Use `git diff` com cores, diffs externos e textconv desligados. Verifique o teto em bytes antes de enviar o quadro, marcando `truncated`. Proponho 1 MiB por patch. Ref que sumiu ou foi trocada e ponto indisponível dão recusa explícita. Com dois pontos iguais, o patch é vazio. Consulta pode ser repetida sem cache por `commandId`, como `attachment.read`. A leitura continua disponível depois da remoção do worktree, enquanto o repositório e as refs existirem.
- `checkpoint.restore { turnId, point, id, expectedRestoreId }` (`restoreCheckpoint(input)`, `point: 'before' | 'after'`) devolve `{ worktree }`. Só no próprio worktree gerenciado, ainda `ready`, sem turno, fila ou captura ativa. O servidor usa `id` da tentativa (UUID) e o último `expectedRestoreId: string | null` para recusar um pedido antigo após outro restore. Fecha a sessão ociosa e espera a saída antes de tocar o checkout. Valide caminho, associação Git e ref esperada. Valide também os caminhos afetados, incluindo colisão com ignorados, diferenças só de caixa e travessia de links ou junções. Recuse antes de escrever quando não der para preservar esses caminhos.
- Grave a intenção `applying`; capture o estado atual em ref própria de segurança e grave sua ref e OID junto da intenção antes da primeira escrita. Restaure a diferença de arquivos entre o estado atual e o alvo usando índice temporário (por exemplo `git restore --source=<oid> --worktree` sobre os caminhos afetados, com o índice temporário representando o estado de partida). Inclua exclusão de arquivos visíveis ausentes no alvo. Preserve o índice real, `HEAD` e a branch, inclusive se já havia staged changes. A conversa, turnos, itens e checkpoints continuam como antes. A resposta indica conclusão só após conferir o resultado. Em falha durante a escrita, tente repor a captura de segurança enquanto a pasta e a reserva ainda forem válidas. Se a reposição não puder ser confirmada, mantenha a ref e o estado `interrupted` e bloqueie novos turnos nesse worktree até intervenção do host.
- `checkpoint.recover { worktreeId, restoreId, action }` (`recoverCheckpointRestore(input)`) resolve uma restauração `interrupted`. `action: 'restoreBackup' | 'acceptCurrent'`. A primeira respeita as mesmas verificações de Git, caminhos, exclusividade e saída de processos e só libera após confirmação da reposição. A segunda registra a aceitação explícita do estado atual, sem escrever nos arquivos. Ambas devolvem `{ worktree }` e preservam a ref de segurança. Registre a escolha em `restore.recoveredBy` antes de liberar a pasta. O cliente pode ler o estado e apresentar o motivo antes da escolha. Se a pasta estiver indisponível, o agente ainda pode ser desvinculado explicitamente. Enquanto houver restauração incompleta, a pasta também fica indisponível para vínculo a outro agente. No primeiro recorte, conserve as refs de turnos e de segurança e documente o crescimento de objetos. Indique quais refs pertencem ao relay para manutenção explícita no Git.

*Estado, falhas e encerramento.*

- `Snapshot.projects?`, `worktrees?` e `checkpoints?` são listas novas. O servidor novo sempre envia as listas, inclusive vazias. Cada mudança pública tem evento `project`, `worktree` ou `checkpoint` com o registro inteiro, inclusive tombstones. Acrescente os tipos ao `Store` e aos exports de protocolo. Toda intenção e todo resultado passam por `commit`, em transações curtas, com entrega posterior na ordem de `seq`. O conteúdo do checkout fica nos objetos Git e sai pelo resultado da consulta de diff. Valide forma no servidor (`bad_request`) e regra no motor (`rejected`). Use os quadros autenticados existentes. Falha de Git ou setup pertence à operação. Falha de gravação continua fatal no caminho de `StateFailure` e `stop()`, inclusive se o Git já fez a operação. A ref de segurança e a intenção gravada permitem inspecionar esse caso depois.
- `stop()` bloqueia trabalho novo, abandona turnos, cancela e recolhe processos Git e setup, fecha sessões e espera no orçamento de encerramento existente. Termine os registros que puder antes de fechar o estado. Não reaplique checkout ou restore de forma assíncrona depois de resolver. Se uma escrita em disco ficou sem conclusão confirmada, preserve a intenção e os artefatos. Remover um agente durante uma captura invalida a continuação dele e fecha o processo. A captura pendente desse turno vira indisponível e o vínculo persistido fica preservado. Um agente recriado com o mesmo nome só opera depois de liberar a reserva e confirmar a saída do anterior.
- Na reabertura, antes de despachar agentes vinculados, valide operações que ficaram em `creating` ou `removing`. Checkout ou setup interrompidos ficam `failed` com os dados já gravados e podem ser inspecionados ou limpos. Ausência comprovada após remoção conclui como `removed`. Uma `restore.applying` vira `interrupted` e a pasta fica bloqueada como acima. Ponto de captura `pending` fica indisponível, preservando o outro ponto se confirmado. Não capture o disco de agora como se fosse o estado do turno antigo. Faça a reconciliação no caminho existente de recuperação e subida, sem reexecutar setup, iniciar provedor, adotar pastas só pelo nome ou apagar artefatos de operação incerta. O segundo reinício produz o mesmo estado, sem eventos duplicados.
- Projetos, worktrees e checkpoints usam a tabela genérica de registros. Os campos acrescidos são opcionais e arquivos antigos abrem com listas vazias. Sem migração ou aumento de `SCHEMA_VERSION`. Sem capacidade nova dos adaptadores. `PROTOCOL_VERSION` fica no valor da main. Suba o número do meio da versão do pacote, descreva comandos, limites, semântica de volta dos arquivos e o requisito de Git no README e acrescente uma linha em “Pendências do staticCore”. O cliente atual aplica os eventos conhecidos e avança o cursor para os demais. Nenhuma adaptação é exigida para os cards que continuam usando `cwd` avulsa. Integração visual fica para o cliente. Confira a recriação de agentes em `strelay serve` e `strelay run --resume`, sem introduzir novos comandos de terminal nesta parte.

**Decisões de desenho.**

1. **Cadastro local com raiz fixa.** A variante com clones, raízes móveis e vários repositórios exigiria identificar os checkouts de novo a cada movimento. Uma raiz existente resolve o cadastro e deixa inequívoco o repositório de um worktree.
2. **Criação explícita e vínculo separado.** Um `agent.add` que também prepara Git e executa setup teria de manter a criação síncrona existente enquanto administra operações externas. Dois comandos permitem acompanhar e limpar a preparação e só trocar a pasta depois de ela estar pronta.
3. **Worktree com um agente, e base local por OID.** Checkouts compartilhados, inclusive a raiz, dificultam atribuir mudanças a um turno. Serializar turnos inteiros em pasta compartilhada também pode travar um `ask` entre pares. O recorte usa worktrees exclusivos no motor e deixa fetch e atualização de base a cargo do usuário.
4. **Conversa nova quando a pasta realmente muda.** Reutilizar diretamente o id nativo seria uma aposta na capacidade do CLI de achar a conversa em outro diretório. A pasta faz parte da retomada no Claude. Mantêm-se os registros e a retomada ao voltar à pasta de uma conversa conhecida.
5. **Refs Git e dois pontos de captura.** Um commit na branch alteraria o histórico do usuário. A mesma captura usada como fim de um turno e início do próximo atribuiria ao agente edições feitas no intervalo. Os dois pontos usam refs próprias e índice temporário. O custo é duas capturas por turno vinculado.
6. **Restore explícito de arquivos.** A reversão de conversa do T3 requer operações diferentes dos provedores e pode comprometer o contexto se só uma metade da recuperação funcionar. O primeiro recorte recupera os arquivos do próprio checkout e mantém o histórico legível, com ponto de segurança para falha parcial.
7. **Limpeza explícita e sem força.** Apagar em `removeAgent`, em `stop()` ou usar `--force` pode eliminar trabalho que nunca entrou num commit e surpreender quem restaura o agente. A operação do host conserva a branch e recusa um checkout sujo. Um intent gravado permite decidir o próximo passo depois de uma queda sem adivinhar qual fase rodou.

**Windows.** Use pasta gerenciada curta, ids opacos e argv separado, com Git for Windows e `core.longpaths` por invocação quando necessário, sem mudar a configuração global. Caminho longo ainda pode falhar no Node, no interpretador de setup ou no CLI. Teste espaço, acentos, diferença só de caixa, junções e caminhos de drive distintos. Compare caminhos canônicos e faça a conferência imediatamente antes de qualquer escrita ou remoção. Aguarde a saída real dos processos conhecidos. Git pode recusar arquivos abertos mesmo depois disso, inclusive por editor, antivírus ou descendente que sobreviveu ao CLI. Devolva a causa, guarde o checkout e permita nova tentativa. A captura delimita o que o motor observa em disco. Uma edição externa simultânea pode aparecer entre os dois pontos do turno.

**Fora do escopo.** Clone ou cadastro remoto, troca de raiz cadastrada, vários repositórios no mesmo projeto, fetch automático, submódulos e sparse checkout, adoção de worktree criado fora do relay, isolamento de filhos por worktree, handoff iniciado pelo agente ou entre máquinas, continuação automática ao mover, checkpoints no checkout raiz ou avulso, rollback da conversa do provedor, restauração do staging, coleta automática de refs e interface no staticCore.

**Pronto quando.**

- `test/engine.test.ts` e testes Git com repositórios temporários: múltiplos projetos, raiz sem Git, caminho canônico duplicado, atualização e remoção com vínculo, compatibilidade da `cwd` avulsa, move com vínculo esperado desatualizado, fila, processo antigo que demora ou não sai, disputa pelo mesmo checkout, rejeição de aliases, histórico e troca real de pasta. Um adaptador falso confirma a `cwd` recebida e os ids passados para retomada e fork.
- Worktrees: base por SHA e ref local, base inválida ou que parece opção, branch em uso, raiz sem commit, arquivos sujos na origem, sucesso e falha de setup com script pequeno do Node, timeout e cancelamento, mesma solicitação duas vezes, remoção limpa, remoção recusada com arquivos sujos ou sessão anterior viva, branch preservada, agente removido e restaurado. Testar erro de arquivo travado no Windows com uma falha simulada e, quando reproduzível, um handle aberto no repositório temporário.
- Checkpoints: alterações preexistentes, edições entre turnos, inclusões, exclusões, binário, ignorados, mudança por comando e turno interrompido após escrever. Confirme patch vazio e truncado, ref ausente ou trocada, ordem de commits e ausência de alteração no `HEAD`, no índice real ou nas outras branches. Restore nos dois pontos, preservação de staging e ignorados, colisão arquivo/pasta, caminho com diferença só de caixa, tentativa simultânea, falha parcial e reposição. O teste de recuperação cobre escolha de repor backup ou aceitar o estado. Capture sem rodar CLIs reais.
- `test/state.test.ts`: arquivo antigo, reapertura preservando vínculos e históricos, queda entre intenção e resultado de cada escrita no disco (Git, setup, captura e restore), falha de gravação com efeito já iniciado, recuperação repetida, `stop()` durante setup ou captura, sem processos próprios, eventos ou escritas depois do encerramento confirmado. Mate apenas os processos da fixture, e chame `engine.stop()` no término regular.
- `test/server.test.ts`: comandos e payloads novos, leitura de snapshot e retomada por `seq` com os registros completos, erro de validação e de domínio, reenvio com o mesmo `commandId` em paralelo e histórico depois de reinício. Confira `typecheck`, `test` e `build`. Nenhum teste com agente real.

**Partes entregáveis, um commit por parte.**

1. Cadastro de projetos, vínculo à raiz, movimento entre diretórios, regras de conversa e recriação. Contrato, testes e README da parte.
2. Criação de worktrees, setup, movimento para worktree, limpeza e recuperação de operações Git. Contrato, testes e README da parte.
3. Captura, leitura de diff e restauração dos arquivos, com teste da falha parcial e da recuperação. Atualização final de README, TASKS, nota ao staticCore e versão do pacote.

**Decisões do coordenador sobre o que o rascunho deixou em aberto.**

1. Diffs e checkpoints só em worktrees gerenciados. A raiz do projeto e a `cwd` avulsa ficam de fora nesta tarefa.
2. Mover um agente para outra pasta começa uma conversa nova. Levar o contexto junto fica para depois da tarefa 17, que traz o contexto portátil.
3. O setup é pedido a cada criação (`runSetup: true`); cadastrar um comando de setup não o faz rodar sozinho.
4. Sem poda de refs nesta tarefa; o README diz onde elas ficam e como apagá-las. Com o estado em memória (sem arquivo), `worktree.create` é recusado: os checkouts durariam mais que o catálogo.
5. Um agente num worktree não cria filhos por `delegate` nesta tarefa; delegar a um agente que já existe continua valendo.

O rascunho desta spec foi levantado por um GPT-6.2-Sol sobre o clone do T3 (`c7c6075`) e revisto pelo coordenador.

## Pendências do staticCore

O staticCore não é alterado durante este trabalho. Ele importa os tipos do contrato do próprio pacote (`staticrelay/protocol`, dependência de desenvolvimento por tag do git; hoje `v0.2.0`), e o mesmo pacote é o motor que o build dele empacota (veja "Clientes" no `AGENTS.md`). Subir a tag lá traz os tipos novos e o motor novo juntos, e uma mudança de contrato aparece como erro de tipo. Cada mudança de contrato acrescenta aqui o que ele precisa mudar.

- **Tarefa 9 (0.3.0).** Os tipos vêm do pacote; o que muda para o cliente:
  - `auth` aceita `protocol?: number` e responde `{ ok: true, protocol, version, adapters }`. O cliente deve mandar `protocol: 1` (`PROTOCOL_VERSION`) para ser recusado com clareza por um servidor incompatível.
  - `ErrorCode` ganha `incompatible`; a conexão recusada fecha com o código 4426.
  - `ConnectionFile` (`server.json`) ganha `protocol`.
  - `AgentRecord` ganha `capabilities?: AdapterCapabilities` (`interrupt`, `approvals`, `questions`, `declineMessage`, `planMode`, `commands`, `cost`, `resume`, todos booleanos opcionais). O card pode usá-las em vez do nome do adaptador (por exemplo, para mostrar custo ou o campo de motivo da recusa).
  - Empacotar o motor de novo.
- **Tarefa 10 (0.4.0).** Lido em `src/renderer/engine/` do staticCore (sem alterar nada lá):
  - `package.json`: subir `staticrelay` para a tag da versão (`#v0.4.0`, quando ela existir) e rodar `npm install`; o build empacota o motor novo a partir dele.
  - `client.ts` (~99): `ws.onmessage` trata todo quadro com `stream` como evento ou fotografia. Com `DeltaFrame` no tipo `ServerFrame`, `frame.item.snapshot` e `frame.item.event` deixam de existir na união e o TypeScript acusa `TS2339`. Trocar `'stream' in frame` por `'stream' in frame && frame.stream === 'events'` (e ignorar `stream === 'deltas'`, que só chega a quem pede `deltas: true` no `subscribe`). Sem pedir os pedaços, nada muda em tempo de execução.
  - `model.ts` (~118): o `else` final (`else if (event.isError)`) supõe que todo item que não é `text` nem `tool_use` é `tool_result`. Agora há `reasoning` e `notice`, sem `isError` (outro `TS2339`), e em tempo de execução eles sumiriam da conversa sem erro. Conferir `event.type === 'tool_result'` antes de ler `isError`, e de preferência mostrar o raciocínio e os avisos (`notice.level`, `notice.text`).
  - Opcional: `tool_use.detail` (`ToolDetail`) para mostrar comandos, arquivos, buscas e listas de tarefas do mesmo jeito nos dois CLIs; `tool_result.exitCode`; `TurnRecord.usage` (tokens do turno) junto do custo; as capacidades novas `reasoning`, `streaming` e `usage` em `AgentRecord.capabilities`.
  - Opcional: texto em fluxo. `subscribe { deltas: true }`, juntar os pedaços por `(agent, turn, id)`, trocar o rascunho pelo item de mesmo `id` e descartar no fim do turno os rascunhos que sobraram.
  - O cliente já assina de novo com o cursor quando a conexão cai; o fechamento com 4413 (conexão atrasada demais) cai nesse mesmo caminho.
- **Tarefa 12 (0.5.0).** Lido em `src/renderer/engine/` do staticCore (sem alterar nada lá):
  - `package.json`: subir `staticrelay` para `#v0.5.0` e empacotar de novo.
  - `model.ts` (~120): o `else if (event.isError)` do laço de itens não compila com a variante nova `{ type: "message", messageId, text }` de `ItemRecord.event` (o mesmo `TS2339` da tarefa 10). Conferir `event.type === 'tool_result'` antes de ler `isError`. O item `message` repete uma mensagem que já aparece pela lista de mensagens: ignorá-lo, ou usá-lo para mostrar a mensagem no ponto do turno em que ela entrou.
  - `model.ts` (~109-111): uma mensagem `cancelled` cai no ramo genérico e aparece como mensagem entregue (`queued: false`). Tratar `cancelled` como `dropped` (ou escondê-la). Uma mensagem com `steered: true` aparece como mensagem comum, o que basta; a interface pode marcá-la como "entrou no meio do turno".
  - `CommandResult` de `message.send` ganhou `delivery`; quem lê só `messageId` não quebra. A resposta agora chega depois de o adaptador decidir um `steer` (para `queue` continua imediata).
  - `AgentRecord.capabilities` pode mudar depois do `agent.add`: a sessão do Claude a corrige para `steer: false` num CLI sem os sinais exigidos. Decida pelo registro do agente, não pela lista do `auth`.
  - Opcional: `mode` em `message.send` (`queue`, `steer`, `auto`, `interrupt`), escolhido pela capacidade `steer` do agente; `message.edit`, `message.cancel` e `message.move` sobre as mensagens `queued` (ordenadas por `order`); `turn.interrupt { hold: true }`, `AgentRecord.held` e `agent.resume`. `agentPhase` pode mostrar `held` como uma fase própria.
- **Tarefa 13 (0.6.0).** Lido em `src/renderer/engine/` do staticCore (sem alterar nada lá):
  - `package.json`: subir `staticrelay` para `#v0.6.0` e empacotar de novo.
  - `model.ts` (~120): o mesmo `else if (event.isError)` do laço de itens não compila com a variante nova `{ type: "plan", text, id? }` de `ItemEvent` (`TS2339`, como nas tarefas 10 e 12); em tempo de execução o plano some da conversa. Conferir `event.type === 'tool_result'` antes de ler `isError` e mostrar o `plan` (markdown). Com `deltas: true`, os pedaços de `kind: "plan"` se juntam como os de texto.
  - `model.ts` (~35, `OPTIONS`): o card escreve `permissionMode` (Claude) e `sandbox`/`approvalPolicy` (Codex) nas opções. Pode trocar isso por `mode` e `interaction` no `AgentDefinition` (`agent.add`) e no `agent.update`, iguais para os dois CLIs, escolhendo entre os `capabilities.modes` do agente e mostrando o plano só com `capabilities.planMode`. Com `mode`, as três opções antigas passam a ser ignoradas pelo motor; sem `mode`, valem como antes.
  - `StatusView` (~155): `status.mode` e `status.interaction` dizem o que está valendo (pode ser menos que o pedido); `AgentRecord.mode`/`interaction`, o que foi pedido. Depois de um plano aprovado no Claude, `interaction` do agente vira `default` sozinho.
  - Plano no Codex: a resposta do turno é o próprio plano; para executar, o card manda `agent.update { interaction: "default" }` e uma mensagem.
  - `planMode` agora quer dizer só "tem modo de plano". Para esperar um pedido de aprovação na saída do plano, use a capacidade nova `planApproval` (Claude sim, Codex não).
  - Com `mode`, `agent.add` e `agent.update` recusam (`rejected`) opções que mexem em permissão: `extraArgs` do Claude e chaves de `config` do Codex (lista no README, seção "Modos"). O card não manda `extraArgs` hoje.
  - A entrada (`input`) dos pedidos de aprovação do Codex agora traz todos os parâmetros do pedido (menos ids): quem mostra `input.command` deve aceitar também a forma de rede (`networkApprovalContext`, sem `command`).
  - Uma resposta `acceptForSession` que chega tarde (outra sessão, outra conversa) é gravada como `accept` no registro do pedido (`decision`). O "sempre nesta sessão" vale só enquanto o processo do agente vive: depois de reaberto, o motor pergunta de novo.
  - `extraArgs` com `--mcp-config`, e `config` com `mcp_servers` inteiro na raiz ou chaves sob `mcp_servers.relay`, são recusados mesmo sem `mode` (o card não manda nenhum deles hoje).
  - Agente gravado que o servidor não consegue recriar aparece como `removed` depois da subida, com o aviso só no stderr.
  - A URL da ponte MCP mudou de forma (`/mcp/<segredo da sessão>`); não afeta o cliente, que não a usa.
  - Pedidos de aprovação do Codex feitos antes de o turno ser confirmado trazem `turnUnconfirmed` na entrada e são resolvidos como `accept` mesmo que o usuário escolha "sempre nesta sessão".
- **Tarefa 14 (0.7.0).** Lido em `src/renderer/engine/client.ts` e `model.ts` do staticCore (sem alterar nada lá). Nada quebra na compilação nem em tempo de execução: `applyEvent` ignora o tipo novo `conversation`, `fromSnapshot` ignora `Snapshot.conversations`, e `AgentRecord.forkFrom` é opcional.
  - `package.json`: subir `staticrelay` para `#v0.7.0` e empacotar de novo.
  - `session.reset` não apaga mais: a conversa fica no histórico (`conversations` da fotografia e eventos `conversation`). O `session.reset` que `syncCommands` (~90) manda depois de trocar o CLI de um card continua certo, mas é redundante: `agent.add` com um adaptador de outro tipo já não continua a conversa guardada.
  - `conversation()` (~140) junta os itens de todos os turnos do agente, de todas as conversas. Depois de um `session.switch` (ou de um `/clear`), o card mistura conversas. Filtrar pelos turnos da conversa atual mostra só ela. Agrupe por `TurnRecord.conversation` (o `id` do `ConversationRecord`), não por `sessionId`: dois tipos de CLI podem dar o mesmo `sessionId` a conversas do mesmo agente. `agentCost` (~170) soma pelo `sessionId` e deve passar a somar pelos turnos cujo `conversation` é o `id` da conversa atual (a de `agent`, `adapter` e `sessionId` do agente); o turno em curso já leva `sessionId` e `conversation` (desde o começo, ou assim que o CLI diz a conversa nova), e um turno em curso pode chegar em dois eventos `running`, o segundo com `sessionId`: aplicar pelo `id`, como `applyEvent` já faz.
  - Opcional: lista das conversas do card (`ConversationRecord`, sem as `forgotten`, por `used`; uma conversa é única por `agent`, `adapter` e `sessionId`, e `session.forget`/`rename` aceitam `adapter` para as de outro tipo de CLI) com `session.switch`, `session.rename` e `session.forget`; "bifurcar card" com `agent.fork { from, agent: { name } }` quando `capabilities.fork`; o aviso `notice` de código `retrying` para dizer que o agente está esperando o provedor. Reabrir um projeto continua por `agent.add`, que já traz a conversa e o histórico; `agent.restore` serve para quem não guarda a definição do agente.
- **Tarefa 11 (0.9.0).** Lido em `src/renderer/engine/client.ts`, `model.ts` e `src/renderer/cards/AgentCard.tsx` (~113) do staticCore (sem alterar nada lá). Nada quebra na compilação nem em tempo de execução: `MessageRecord.attachments` é opcional, os comandos novos só acrescentam variantes a `Command` e a `CommandResult`, e a capacidade nova é opcional.
  - `package.json`: subir `staticrelay` para `#v0.9.0` e empacotar de novo.
  - Para mandar imagens e arquivos pelo card: `attachment.add { name, mimeType, data }` (base64) para cada arquivo, depois `message.send { to, text, attachments: [ids] }` (hoje `AgentCard.tsx` manda só `{ to, text }`). Um texto que começa com `/` não pode levar anexos (`rejected`). Limites padrão: 10 MiB por imagem (gif, jpeg, png, webp, com o conteúdo conferido), 20 MiB por arquivo, 10 por mensagem; um quadro maior que o aceito fecha a conexão com 1009, e o cliente já reconecta.
  - `conversation()` em `model.ts` (~109) pode mostrar os anexos de cada mensagem (`message.attachments`: `name`, `kind`, `mimeType`, `size`, `delivery`) e, para mostrar uma imagem, pedir `attachment.read { id }` (base64). Um anexo não usado some depois de uma hora: mande a mensagem logo depois de guardar.
  - `AgentRecord.capabilities.attachments` diz o que vai na própria mensagem; o resto chega ao agente como caminho, e um agente em sandbox pode não conseguir lê-lo (o card pode avisar isso quando a capacidade falta para o tipo).
- **Tarefa 15 (0.10.0).** Lido em `src/renderer/engine/client.ts` e `model.ts` do staticCore (sem alterar nada lá). Nada quebra na compilação: `applyEvent` ignora o tipo novo `task`, `fromSnapshot` ignora `Snapshot.tasks`, e os campos novos são opcionais. Mas o comportamento quebra assim que um agente delega sem `agent`:
  - `package.json`: subir `staticrelay` para `#v0.10.0` e empacotar de novo.
  - `syncCommands` (`model.ts`, ~74): remove todo agente que não é de um card (`agent.remove` para quem não está em `desired`). Um filho criado por `delegate` (registro com `parent`) seria removido na rodada seguinte, e com ele a tarefa. Ignorar na remoção os agentes com `parent` (eles somem com o pai; o motor já os remove junto).
  - `syncCommands` (~80): compara `peers` do agente com os do card e manda `agent.setPeers` quando diferem. O motor acrescenta o filho aos `peers` de um pai que tem lista (o staticCore sempre manda lista, com `user`), e o `setPeers` seguinte tiraria o filho: o pai deixaria de alcançá-lo. Comparar e mandar os pares sem os filhos do agente (os agentes com `parent` igual ao nome dele) e acrescentá-los de volta ao mandar.
  - Opcional: mostrar os filhos (um card não tem como mostrá-los hoje) e as tarefas (`Snapshot.tasks`, evento `task`): de quem, para quem, estado, resultado. As mensagens `task` e `task_result` já aparecem na conversa como mensagens comuns (`conversation()`, ~111), com o `from` de quem mandou; um `title()` de um filho cai no nome do motor, que é o que se quer.
  - Opcional: `task.start`, `task.cancel` e `turn.interrupt { tasks: true }` no card.
- **Tarefa 16 (0.11.0).** Lido em `src/renderer/engine/client.ts` e `model.ts` do staticCore (sem alterar nada lá). Nada quebra na compilação nem em tempo de execução: `applyEvent` (~20) ignora o tipo novo `models`, `fromSnapshot` (~9) ignora `Snapshot.models`, `models.refresh` só acrescenta variantes a `Command` e a `CommandResult`, e `modelKnown`, `effortKnown` e a capacidade `models` são opcionais.
  - `package.json`: subir `staticrelay` para `#v0.11.0` e empacotar de novo.
  - Opcional: o campo de modelo do card (`AgentData.model`, hoje texto livre) pode virar uma lista tirada de `Snapshot.models` e dos eventos `models`, pelo `adapter` do card (`claude` ou `codex`, que é o `kind`); para tê-la antes do primeiro turno, `models.refresh { adapter }` quando o card abre (sobe o CLI por um segundo, sem gastar tokens). O esforço (`OPTIONS`, ~35) pode oferecer os `efforts` do modelo escolhido.
  - Opcional: `statusView` (~157) pode avisar quando `status.modelKnown === false` ("modelo fora do catálogo do CLI") ou `status.effortKnown === false`. Não são erros: o agente roda, e o CLI é quem decide.
