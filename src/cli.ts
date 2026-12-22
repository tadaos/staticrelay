#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
import { randomBytes } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { Engine } from './engine.ts';
import { PROTOCOL_VERSION, type ConnectionFile } from './protocol.ts';
import { clientsCommand } from './cli-clients.ts';
import { modelsCommand } from './cli-models.ts';
import { adapterRegistry } from './profiles.ts';
import { createRenderer, short } from './render.ts';
import { terminalReader } from './terminal.ts';
import { startServer } from './server.ts';
import {
  USER,
  type ApprovalDecision,
  type InteractionMode,
  type JsonSchema,
  type McpServer,
  type RunMode,
  type ToolRules,
  type ChildRules,
  type UserAnswers,
  type UserQuestion,
} from './types.ts';

interface Config {
  maxTurns?: number;
  /** `strelay serve` goes on by itself with the turns a stop of the engine cut short. */
  autoContinue?: boolean;
  /** `strelay serve`: the clients answer secret requests (see `EngineOptions.secretRequests`). */
  secretRequests?: boolean;
  /** `strelay serve`: a second listener, on 127.0.0.1, for paired devices behind a tunnel or proxy. */
  remote?: { port?: number; origins?: string[] };
  turnTimeoutMs?: number;
  maxDepth?: number;
  maxChildren?: number;
  maxContextChars?: number;
  /** ACP profiles by name (`AcpProfile`): each name is an adapter the agents may use. */
  acpAdapters?: Record<string, unknown>;
  agents: Array<{
    name: string;
    adapter: string;
    role?: string;
    cwd?: string;
    model?: string;
    peers?: string[];
    mode?: RunMode;
    interaction?: InteractionMode;
    autoCompact?: number;
    mcpServers?: Record<string, McpServer>;
    userMcp?: boolean;
    tools?: ToolRules;
    children?: ChildRules;
    options?: Record<string, unknown>;
  }>;
}

const USAGE = `uso: strelay run <config.json> [--to <agente>] [--resume] [--output-schema <arquivo>] "<mensagem>"
     strelay run <config.json> --continue

  --to             agente que recebe a mensagem (padrao: o primeiro do config)
  --resume         continua as conversas da execucao anterior deste config
  --output-schema  JSON Schema (num arquivo) do resultado que o agente entrega
                   por submit_output; o JSON entregue e impresso no fim
  --continue       em vez de uma mensagem nova, retoma os turnos que a execucao
                   anterior deixou cortados (o motor caiu ou foi morto no meio)

O estado fica em .relay/state.db, ao lado do config.

Ctrl+C interrompe os turnos em andamento; Ctrl+C de novo encerra.

     strelay serve [config.json] [--dir <pasta>] [--port <n>] [--token-stdin]
                   [--remote-port <n>]

  Sobe o motor como servidor WebSocket local (127.0.0.1) para interfaces se
  ligarem. Os agentes do config sao criados na subida; os clientes podem criar
  outros. O estado fica em <pasta>/.relay/state.db e os agentes criados antes
  voltam com suas conversas. Os agendamentos rodam enquanto o servidor esta
  de pe. Com "autoContinue": true no config, os turnos cortados por uma queda
  sao retomados na subida.

  --dir          pasta base (padrao: a do config, ou a atual)
  --port         porta (padrao: uma livre)
  --secret-requests  os clientes respondem pedidos de segredo (o mesmo que
                 "secretRequests": true no config); sem isso, o agente que pede
                 um segredo e recusado na hora
  --token-stdin  le o token de acesso da primeira linha do stdin e encerra
                 quando o stdin fechar; sem isso, gera um token e o grava com
                 a porta em <pasta>/.relay/server.json
  --remote-port  abre uma segunda porta, tambem so em 127.0.0.1, para aparelhos
                 pareados (o mesmo que "remote": { "port": <n> } no config; 0
                 escolhe uma livre). Ela so deve sair da maquina por um tunel ou
                 proxy que cuide do TLS. Os aparelhos entram com o codigo de
                 strelay clients invite

     strelay clients invite [--permissions read,send,respond] [--label <nome>]
     strelay clients list
     strelay clients revoke <id>
     strelay clients set-permissions <id> --permissions <lista>
     strelay clients cancel-invite
          [--dir <pasta>] [--token-stdin]

  Administra os aparelhos pareados de um servidor que esta de pe, pela porta
  local (le <pasta>/.relay/server.json). invite mostra um codigo de 8 simbolos
  que vale uma vez, por 5 minutos; o aparelho o troca por uma credencial de
  30 dias. Permissoes: read (ver), send (mandar mensagens e anexos), respond
  (responder aprovacoes e perguntas); read sempre vai junto. Padrao: read.
  Com --token-stdin, o token do dono vem da primeira linha do stdin.

     strelay models <adaptador> [--config <config.json>]

  Sobe o CLI do adaptador so para ler os modelos que ele oferece e o encerra:
  nenhum turno roda e nenhum token e gasto. Mostra a lista; nada e gravado.
  Os adaptadores sao claude, codex e os perfis ACP de acpAdapters no config.`;

const DECISIONS = '[s] sim  [t] sempre nesta sessao  [n] nao (pode dar o motivo: "n use outro arquivo")  [c] cancelar o turno';

function parseDecision(answer: string): ApprovalDecision {
  const [, key = '', rest = ''] = /^\s*(\S*)\s*(.*)$/.exec(answer) ?? [];
  if (/^(s|sim|y|yes)$/i.test(key)) return { type: 'accept' };
  if (/^(t|sempre)$/i.test(key)) return { type: 'acceptForSession' };
  if (/^(c|cancelar)$/i.test(key)) return { type: 'cancel' };
  return { type: 'decline', message: rest.trim() || undefined };
}

/** Numbers pick options; anything else is taken as the user's own words. */
function parseAnswer(answer: string, question: UserQuestion): string[] {
  const parts = answer.split(',').map((part) => part.trim()).filter(Boolean);
  const picked = parts.map((part) => (/^\d+$/.test(part) ? question.options[Number(part) - 1]?.label : undefined));
  return picked.every((label) => label !== undefined) ? (picked as string[]) : [answer.trim()];
}

/** Answers approval requests and agent questions on the terminal, one at a time. */
function terminalHost(engine: Engine): { close(): void } {
  // Ctrl+C typed while a secret is read (raw mode, no signal): refused, then handled as any Ctrl+C.
  // A terminal that cannot be put back after a hidden read: the run ends as on a second Ctrl+C, with the
  // engine stopped (its agents' processes closed), instead of the error taking the CLI down with them open.
  const reader = terminalReader(
    process.stdin,
    () => process.emit('SIGINT'),
    (error) => {
      console.error(`\nnao foi possivel devolver o terminal ao modo normal: ${error instanceof Error ? error.message : String(error)}`);
      void engine.stop().then(() => process.exit(1));
    },
  );
  const { nextLine } = reader;
  const hiddenLine = async (): Promise<string | undefined> => {
    try {
      return await reader.hiddenLine();
    } finally {
      if (process.stdin.isTTY) process.stdout.write('\n');
    }
  };

  // A request may expire (turn ended, cancelled) while it waits for its turn at the terminal.
  const open = new Set<number>();
  /** The secret request whose value is being typed, if any. */
  let reading: number | undefined;
  let queue = Promise.resolve();
  engine.on((event) => {
    if (event.type !== 'request') return;
    const request = event.record;
    if (request.status !== 'pending') {
      open.delete(request.id);
      // Expired while its value was being typed: the hidden read ends now, not at the next Enter.
      if (request.id === reading && reader.cancelHidden()) console.log('  o pedido expirou antes da resposta');
      return;
    }
    open.add(request.id);
    if (request.kind === 'approval') {
      queue = queue.then(async () => {
        if (!open.has(request.id)) return;
        process.stdout.write(
          `\n  [${request.agent}] quer usar ${request.tool} ${short(request.input, 500)}\n  ${DECISIONS}\n  > `,
        );
        const answer = await nextLine();
        if (answer === undefined) {
          console.log('(sem terminal para responder)');
          engine.resolveApproval(request.id, { type: 'decline', message: 'No one is available to approve.' });
          return;
        }
        engine.resolveApproval(request.id, parseDecision(answer));
      });
    } else if (request.kind === 'secret') {
      queue = queue.then(async () => {
        if (!open.has(request.id)) return;
        // The agent's reason may have line breaks: shown on one line.
        const reason = request.reason.replace(/\s+/g, ' ');
        process.stdout.write(
          `\n  [${request.agent}] pede o segredo "${request.label}": ${reason}\n  digite o valor (nao aparece; vazio = recusar) > `,
        );
        reading = request.id;
        const value = await hiddenLine();
        reading = undefined;
        if (!open.has(request.id)) return;
        try {
          if (value) engine.provideSecret(request.id, value);
          else engine.answerQuestion(request.id, undefined);
        } catch (error) {
          // Never the value: only why it was not taken.
          console.log(`  segredo nao entregue: ${error instanceof Error ? error.message : String(error)}`);
          engine.answerQuestion(request.id, undefined);
        }
      });
    } else {
      queue = queue.then(async () => {
        const answers: UserAnswers = {};
        for (const question of request.questions) {
          if (!open.has(request.id)) return;
          const options = question.options
            .map((option, i) => `\n    ${i + 1}. ${option.label}${option.description ? ` — ${option.description}` : ''}`)
            .join('');
          const how = question.multiSelect ? 'numeros separados por virgula' : 'numero';
          process.stdout.write(
            `\n  [${request.agent}] pergunta${question.header ? ` (${question.header})` : ''}: ${question.question}${options}\n  resposta (${how}, ou texto livre; vazio = nao responder) > `,
          );
          const answer = await nextLine();
          if (!answer?.trim()) {
            engine.answerQuestion(request.id, undefined);
            return;
          }
          answers[question.id] = parseAnswer(answer, question);
        }
        engine.answerQuestion(request.id, answers);
      });
    }
  });

  return { close: () => reader.close() };
}

/**
 * Where an agent of the config, or one of an earlier run, works: the place the
 * state knows it by (a project's root, a worktree), which no `cwd` overrides;
 * else `cwd`, from `baseDir`. A `cwd` the config gives for an agent the state
 * knows in a registered place is left out: the place is moved with
 * `agent.moveWorkspace`, not by editing the config.
 */
function placeOf(engine: Engine, baseDir: string, name: string, cwd: string | undefined, configured: boolean) {
  const workspace = engine.agentRecord(name)?.workspace;
  if (workspace) {
    if (configured && cwd !== undefined) console.error(`  agente ${name}: o "cwd" do config foi ignorado; ele trabalha num lugar cadastrado (mude com agent.moveWorkspace)`);
    return { workspace };
  }
  return { cwd: resolve(baseDir, cwd ?? '.') };
}

interface ServeFlags {
  dir?: string;
  port?: string;
  'remote-port'?: string;
  'token-stdin'?: boolean;
  'secret-requests'?: boolean;
}

async function serve(configArg: string | undefined, flags: ServeFlags): Promise<number> {
  const configPath = configArg ? resolve(configArg) : undefined;
  const config: Config = configPath ? (JSON.parse(readFileSync(configPath, 'utf8')) as Config) : { agents: [] };
  const adapters = adapterRegistry(config.acpAdapters);
  const baseDir = resolve(flags.dir ?? (configPath ? dirname(configPath) : '.'));
  const workDir = join(baseDir, '.relay');
  const dbPath = join(workDir, 'state.db');
  const connectionPath = join(workDir, 'server.json');
  mkdirSync(workDir, { recursive: true });

  // From stdin the token never touches the disk nor the command line.
  const input = createInterface({ input: process.stdin });
  const token = flags['token-stdin']
    ? await new Promise<string>((res) => input.once('line', (line) => res(line.trim())))
    : randomBytes(24).toString('hex');
  if (!token) {
    console.error('token vazio');
    return 2;
  }

  // The engine shuts itself down if its state cannot be saved; the server goes with it.
  let failed: Error | undefined;
  let finish!: () => void;
  const finished = new Promise<void>((done) => (finish = done));
  const engine: Engine = new Engine({
    maxTurns: config.maxTurns,
    turnTimeoutMs: config.turnTimeoutMs,
    maxDepth: config.maxDepth,
    maxChildren: config.maxChildren,
    adapters,
    maxContextChars: config.maxContextChars,
    autoContinue: config.autoContinue === true,
    workDir,
    dbPath,
    approvals: true,
    secretRequests: flags['secret-requests'] === true || config.secretRequests === true,
    onFailure: (failure) => {
      failed = failure;
      console.error(`o estado nao pode ser gravado; encerrando: ${failure.message}`);
      finish();
    },
    // An agent's question to the user becomes a request any client can answer.
    onUserAsk: async (_from, text, session) => {
      const answers = await session?.askUser([{ id: 'answer', question: text, options: [] }]);
      const answer = answers?.answer?.join(', ');
      if (!answer) throw new Error('the user did not answer');
      return answer;
    },
  });
  for (const turn of engine.recovered.turns) {
    console.log(`  [${turn.agent}] turno ${turn.id} estava em andamento quando o motor parou: interrompido pelo reinicio`);
  }
  // Agents of the config first, then the ones clients created in earlier runs.
  const stored = engine.snapshot().agents.filter((agent) => !agent.removed);
  const definitions = [
    ...config.agents.map((agent) => ({ agent, restored: false })),
    ...stored
      .filter((agent) => !config.agents.some((given) => given.name === agent.name))
      .map((agent) => ({ agent, restored: true })),
  ];
  for (const { agent, restored } of definitions) {
    const make = Object.hasOwn(adapters, agent.adapter) ? adapters[agent.adapter] : undefined;
    if (!make) {
      console.error(`  agente ${agent.name} ignorado: adaptador desconhecido "${agent.adapter}"`);
      continue;
    }
    const { name, role, model, peers, mode, interaction, autoCompact, mcpServers, userMcp, tools, children, options } = agent;
    try {
      engine.addAgent({
        name,
        role,
        model,
        peers,
        mode,
        interaction,
        autoCompact,
        mcpServers,
        userMcp,
        tools,
        ...(children !== undefined ? { children } : {}),
        options,
        adapter: make(),
        ...placeOf(engine, baseDir, name, agent.cwd, !restored),
      });
    } catch (error) {
      // An agent of the config is the user's input: its error stops the start. One of an earlier
      // run that no longer passes is left out, removed, and the others go on.
      if (!restored) throw error;
      console.error(`  agente ${name} nao recriado: ${error instanceof Error ? error.message : String(error)}`);
      engine.retireAgent(name);
    }
  }
  const render = createRenderer();
  engine.on((event) => {
    const line = render(event);
    if (line) console.log(line);
  });

  const remote =
    flags['remote-port'] !== undefined || config.remote
      ? {
          transport: 'proxy' as const,
          port: flags['remote-port'] !== undefined ? Number(flags['remote-port']) : config.remote?.port,
          origins: config.remote?.origins,
        }
      : undefined;
  let server;
  try {
    await engine.start();
    server = await startServer(engine, {
      token,
      port: flags.port ? Number(flags.port) : undefined,
      adapters,
      baseDir,
      remote,
    });
  } catch (error) {
    // Nothing half up: the agents' processes and the state close with the engine.
    console.error(`o servidor nao subiu: ${error instanceof Error ? error.message : String(error)}`);
    await engine.stop();
    input.close();
    return 1;
  }
  const connection: ConnectionFile = { port: server.port, pid: process.pid, protocol: PROTOCOL_VERSION };
  if (!flags['token-stdin']) connection.token = token;
  writeFileSync(connectionPath, JSON.stringify(connection), { mode: 0o600 });
  // Whoever started us reads the port here.
  console.log(JSON.stringify({ listening: server.port, ...(server.remotePort !== undefined ? { remotePort: server.remotePort } : {}) }));

  // Not once: a second signal during the shutdown waits for it instead of ending the process.
  process.on('SIGINT', finish);
  process.on('SIGTERM', finish);
  // Started by another program: when it goes away, so do we.
  if (flags['token-stdin']) input.once('close', finish);
  await finished;
  console.log('encerrando');
  rmSync(connectionPath, { force: true });
  await server.close();
  await engine.stop();
  input.close();
  return failed ? 1 : 0;
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      to: { type: 'string' },
      resume: { type: 'boolean' },
      config: { type: 'string' },
      continue: { type: 'boolean' },
      'output-schema': { type: 'string' },
      dir: { type: 'string' },
      port: { type: 'string' },
      'token-stdin': { type: 'boolean' },
      'secret-requests': { type: 'boolean' },
      'remote-port': { type: 'string' },
      permissions: { type: 'string' },
      label: { type: 'string' },
    },
  });
  const [command, configArg, ...rest] = positionals;
  if (command === 'serve') return serve(configArg, values);
  if (command === 'clients') {
    const input = createInterface({ input: process.stdin });
    try {
      return await clientsCommand(
        {
          action: configArg,
          id: rest[0],
          dir: resolve(values.dir ?? '.'),
          permissions: values.permissions,
          label: values.label,
          tokenStdin: values['token-stdin'],
        },
        {
          log: console.log,
          error: console.error,
          readToken: () => new Promise<string>((res) => input.once('line', res).once('close', () => res(''))),
          usage: USAGE,
        },
      );
    } finally {
      input.close();
    }
  }
  if (command === 'models') {
    const config = values.config ? (JSON.parse(readFileSync(resolve(values.config), 'utf8')) as Partial<Config>) : {};
    return modelsCommand(configArg, adapterRegistry(config.acpAdapters), {
      log: console.log,
      error: console.error,
      signals: process,
      usage: USAGE,
    });
  }
  const prompt = rest.join(' ');
  const continuing = values.continue === true;
  if (command !== 'run' || !configArg || (!prompt && !continuing) || (prompt && continuing)) {
    console.error(USAGE);
    return 2;
  }

  const configPath = resolve(configArg);
  const config = JSON.parse(readFileSync(configPath, 'utf8')) as Config;
  const adapters = adapterRegistry(config.acpAdapters);
  const workDir = join(dirname(configPath), '.relay');
  const dbPath = join(workDir, 'state.db');
  const logPath = join(workDir, 'runs', `${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`);
  mkdirSync(dirname(logPath), { recursive: true });

  const engine = new Engine({
    maxTurns: config.maxTurns,
    turnTimeoutMs: config.turnTimeoutMs,
    maxDepth: config.maxDepth,
    maxChildren: config.maxChildren,
    adapters,
    maxContextChars: config.maxContextChars,
    workDir,
    dbPath,
    approvals: true,
    // The terminal answers secret requests itself.
    secretRequests: true,
  });
  for (const turn of engine.recovered.turns) {
    console.log(`  [${turn.agent}] turno ${turn.id} estava em andamento quando o motor parou: interrompido pelo reinicio`);
  }
  const approver = terminalHost(engine);
  for (const agent of config.agents) {
    const make = Object.hasOwn(adapters, agent.adapter) ? adapters[agent.adapter] : undefined;
    if (!make) throw new Error(`adaptador desconhecido "${agent.adapter}" (agente ${agent.name})`);
    // Its folder as `placeOf` says: a registered place the state knows takes the place of the config's cwd.
    const { cwd, ...rest } = agent;
    engine.addAgent({
      ...rest,
      adapter: make(),
      ...placeOf(engine, dirname(configPath), agent.name, cwd, true),
    });
    // The state remembers each agent's conversation; without --resume (or --continue) start a new one.
    if (!values.resume && !continuing) engine.resetSession(agent.name);
  }

  const render = createRenderer();
  engine.on((event) => {
    appendFileSync(logPath, `${JSON.stringify(event)}\n`);
    const line = render(event);
    if (line) console.log(line);
  });

  const to = values.to ?? config.agents[0]!.name;
  const outputSchema = values['output-schema']
    ? (JSON.parse(readFileSync(resolve(values['output-schema']), 'utf8')) as JsonSchema)
    : undefined;
  // The turn the message starts says where its structured output is.
  let asked: number | undefined;
  let output: { value: unknown } | undefined;
  engine.on((event) => {
    if (event.type === 'message' && event.record.from === USER && event.record.outputSchema) asked ??= event.record.id;
    if (event.type === 'turn' && event.record.messageId === asked && 'output' in event.record) {
      output = { value: event.record.output };
    }
  });
  await engine.start();
  // First Ctrl+C stops the running turns; a second one, or one with nothing running, quits.
  let interrupting = false;
  process.on('SIGINT', () => {
    if (!interrupting && engine.interrupt() > 0) {
      interrupting = true;
      console.log('\ninterrompendo os turnos em andamento (Ctrl+C de novo encerra)');
      return;
    }
    void engine.stop().then(() => process.exit(130));
  });

  let exit = 0;
  if (continuing) {
    try {
      const sent = engine.continueInterrupted();
      if (sent.length === 0) console.log('nada a retomar: nenhum turno da execucao anterior ficou cortado (ou pode ser retomado)');
      // The answers come in the events; wait for every turn they start.
      await engine.idle();
    } catch (error) {
      console.error(`\nfalhou: ${error instanceof Error ? error.message : String(error)}`);
      exit = 1;
    } finally {
      await engine.stop();
      approver.close();
    }
    console.log(`\nlog: ${logPath}\nestado: ${dbPath}`);
    return exit;
  }
  try {
    const answer = await engine.ask(USER, to, prompt, 'queue', { outputSchema });
    await engine.idle(); // Let any `send` still in flight finish.
    console.log(`\n=== resposta de ${to} ===\n${answer}`);
    if (outputSchema) console.log(`\n=== saida estruturada ===\n${JSON.stringify(output?.value, null, 2)}`);
  } catch (error) {
    // A state that could not be saved stops the engine; its cause is in the message.
    console.error(`\nfalhou: ${error instanceof Error ? error.message : String(error)}`);
    exit = 1;
  } finally {
    await engine.stop();
    approver.close();
  }
  console.log(`\nlog: ${logPath}\nestado: ${dbPath}`);
  return exit;
}

process.exitCode = await main();
