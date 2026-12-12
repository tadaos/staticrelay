#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
import { randomBytes } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { ClaudeAdapter } from './adapters/claude.ts';
import { CodexAdapter } from './adapters/codex.ts';
import { Engine } from './engine.ts';
import { PROTOCOL_VERSION, type ConnectionFile } from './protocol.ts';
import { startServer } from './server.ts';
import {
  USER,
  type AgentAdapter,
  type ApprovalDecision,
  type EngineEvent,
  type FailureKind,
  type InteractionMode,
  type RunMode,
  type TurnRecord,
  type UserAnswers,
  type UserQuestion,
} from './types.ts';

interface Config {
  maxTurns?: number;
  turnTimeoutMs?: number;
  agents: Array<{
    name: string;
    adapter: string;
    role?: string;
    cwd?: string;
    model?: string;
    peers?: string[];
    mode?: RunMode;
    interaction?: InteractionMode;
    options?: Record<string, unknown>;
  }>;
}

const adapters: Record<string, () => AgentAdapter> = {
  claude: () => new ClaudeAdapter(),
  codex: () => new CodexAdapter(),
};

const USAGE = `uso: strelay run <config.json> [--to <agente>] [--resume] "<mensagem>"

  --to      agente que recebe a mensagem (padrao: o primeiro do config)
  --resume  continua as conversas da execucao anterior deste config

O estado fica em .relay/state.db, ao lado do config.

Ctrl+C interrompe os turnos em andamento; Ctrl+C de novo encerra.

     strelay serve [config.json] [--dir <pasta>] [--port <n>] [--token-stdin]

  Sobe o motor como servidor WebSocket local (127.0.0.1) para interfaces se
  ligarem. Os agentes do config sao criados na subida; os clientes podem criar
  outros. O estado fica em <pasta>/.relay/state.db e os agentes criados antes
  voltam com suas conversas.

  --dir          pasta base (padrao: a do config, ou a atual)
  --port         porta (padrao: uma livre)
  --token-stdin  le o token de acesso da primeira linha do stdin e encerra
                 quando o stdin fechar; sem isso, gera um token e o grava com
                 a porta em <pasta>/.relay/server.json`;

function short(value: unknown, max = 300): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

const FAILURE_LABEL: Record<FailureKind, string> = {
  usage_limit: 'limite de uso',
  provider: 'provedor',
  transport: 'transporte',
  permission: 'permissao',
  interrupted: 'interrompido',
  unknown: 'desconhecido',
};

const DECISION_LABEL: Record<ApprovalDecision['type'], string> = {
  accept: '✓ permitido',
  acceptForSession: '✓ permitido nesta sessao',
  decline: '✗ negado',
  cancel: '✗ negado, turno cancelado',
};

const NOTICE_MARK = { info: 'i', warning: '!', error: '✗' } as const;

function renderTurn(turn: TurnRecord): string {
  if (turn.status === 'running') return `  [${turn.agent}] turno ${turn.id} iniciado`;
  const cost = turn.costUsd === undefined ? '' : `, US$ ${turn.costUsd.toFixed(4)}`;
  const usage = turn.usage;
  const tokens = !usage
    ? ''
    : `, tokens: ${usage.inputTokens} entrada${usage.cachedInputTokens ? ` (${usage.cachedInputTokens} do cache)` : ''}, ${usage.outputTokens} saida${usage.reasoningTokens ? ` (${usage.reasoningTokens} de raciocinio)` : ''}`;
  const failure = turn.failure;
  const retry = failure?.retryAt ? `, libera em ${new Date(failure.retryAt).toLocaleString('pt-BR')}` : '';
  const lost = failure?.sessionReusable === false ? ', conversa perdida' : '';
  const status =
    turn.status === 'completed'
      ? 'ok'
      : turn.status === 'interrupted'
        ? 'interrompido'
        : `ERRO [${FAILURE_LABEL[failure?.kind ?? 'unknown']}${retry}${lost}]`;
  const seconds = (((turn.endedAt ?? turn.startedAt) - turn.startedAt) / 1000).toFixed(1);
  return `  [${turn.agent}] turno ${turn.id} ${status} (${seconds}s${cost}${tokens}): ${short(turn.text ?? '', 600)}`;
}

function render(event: EngineEvent): string | undefined {
  switch (event.type) {
    case 'agent':
      return event.record.held ? `  [${event.record.name}] fila retida ate uma nova mensagem` : undefined;
    case 'message': {
      const message = event.record;
      if (message.status === 'rejected') {
        return `  ✗ ${message.from} → ${message.to} recusado: ${message.reason}`;
      }
      if (message.status === 'dropped') {
        return `  ✗ ${message.from} → ${message.to} descartada: ${message.reason}`;
      }
      if (message.status === 'cancelled') return `  ✗ ${message.from} → ${message.to} cancelada`;
      if (message.steered) return `  [${message.to}] recebeu no meio do turno ${message.turn}`;
      // "started" is the same message again, now taken by a turn.
      if (message.status === 'started') return undefined;
      return `\n${message.from} → ${message.to} (${message.kind}): ${short(message.text, 600)}`;
    }
    case 'turn':
      return renderTurn(event.record);
    case 'request': {
      const request = event.record;
      if (request.status === 'pending') return undefined; // Shown by the prompt itself.
      if (request.status === 'expired') return `  [${request.agent}] pedido ${request.id} expirou sem resposta`;
      if (request.kind === 'approval') {
        return `  [${request.agent}] ${DECISION_LABEL[request.decision?.type ?? 'decline']}`;
      }
      return `  [${request.agent}] ${request.answers ? `respondido: ${short(request.answers)}` : 'pergunta sem resposta'}`;
    }
    case 'item': {
      const { agent, event: inner } = event.record;
      if (inner.type === 'text') return `  [${agent}] ${short(inner.text)}`;
      if (inner.type === 'reasoning') return `  [${agent}] (raciocinio) ${short(inner.text)}`;
      if (inner.type === 'plan') return `  [${agent}] (plano) ${short(inner.text, 2000)}`;
      if (inner.type === 'notice') return `  [${agent}] ${NOTICE_MARK[inner.level]} ${short(inner.text)}`;
      if (inner.type === 'tool_use') return `  [${agent}] ⚙ ${inner.name} ${short(inner.input)}`;
      if (inner.type === 'tool_result' && inner.isError) return `  [${agent}] ⚙ erro: ${short(inner.text)}`;
      return undefined;
    }
  }
}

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
  const rl = createInterface({ input: process.stdin });
  const buffered: string[] = [];
  let waiter: ((line: string | undefined) => void) | undefined;
  let closed = false;

  rl.on('line', (line) => {
    if (waiter) waiter(line);
    else buffered.push(line);
  });
  rl.on('close', () => {
    closed = true;
    waiter?.(undefined);
  });

  const nextLine = (): Promise<string | undefined> => {
    if (buffered.length > 0) return Promise.resolve(buffered.shift());
    if (closed) return Promise.resolve(undefined);
    return new Promise((res) => {
      waiter = (line) => {
        waiter = undefined;
        res(line);
      };
    });
  };

  // A request may expire (turn ended, cancelled) while it waits for its turn at the terminal.
  const open = new Set<number>();
  let queue = Promise.resolve();
  engine.on((event) => {
    if (event.type !== 'request') return;
    const request = event.record;
    if (request.status !== 'pending') {
      open.delete(request.id);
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

  return { close: () => rl.close() };
}

interface ServeFlags {
  dir?: string;
  port?: string;
  'token-stdin'?: boolean;
}

async function serve(configArg: string | undefined, flags: ServeFlags): Promise<number> {
  const configPath = configArg ? resolve(configArg) : undefined;
  const config = configPath ? (JSON.parse(readFileSync(configPath, 'utf8')) as Config) : { agents: [] };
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
    workDir,
    dbPath,
    approvals: true,
    onFailure: (failure) => {
      failed = failure;
      console.error(`o estado nao pode ser gravado; encerrando: ${failure.message}`);
      finish();
    },
    // An agent's question to the user becomes a request any client can answer.
    onUserAsk: async (from, text) => {
      const answers = await engine.requestUserInput(from, [{ id: 'answer', question: text, options: [] }]);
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
    const { name, role, model, peers, mode, interaction, options } = agent;
    try {
      engine.addAgent({
        name,
        role,
        model,
        peers,
        mode,
        interaction,
        options,
        adapter: make(),
        cwd: resolve(baseDir, agent.cwd ?? '.'),
      });
    } catch (error) {
      // An agent of the config is the user's input: its error stops the start. One of an earlier
      // run that no longer passes is left out, removed, and the others go on.
      if (!restored) throw error;
      console.error(`  agente ${name} nao recriado: ${error instanceof Error ? error.message : String(error)}`);
      engine.retireAgent(name);
    }
  }
  engine.on((event) => {
    const line = render(event);
    if (line) console.log(line);
  });

  await engine.start();
  const server = await startServer(engine, {
    token,
    port: flags.port ? Number(flags.port) : undefined,
    adapters,
    baseDir,
  });
  const connection: ConnectionFile = { port: server.port, pid: process.pid, protocol: PROTOCOL_VERSION };
  if (!flags['token-stdin']) connection.token = token;
  writeFileSync(connectionPath, JSON.stringify(connection), { mode: 0o600 });
  // Whoever started us reads the port here.
  console.log(JSON.stringify({ listening: server.port }));

  process.once('SIGINT', finish);
  process.once('SIGTERM', finish);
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
      dir: { type: 'string' },
      port: { type: 'string' },
      'token-stdin': { type: 'boolean' },
    },
  });
  const [command, configArg, ...rest] = positionals;
  if (command === 'serve') return serve(configArg, values);
  const prompt = rest.join(' ');
  if (command !== 'run' || !configArg || !prompt) {
    console.error(USAGE);
    return 2;
  }

  const configPath = resolve(configArg);
  const config = JSON.parse(readFileSync(configPath, 'utf8')) as Config;
  const workDir = join(dirname(configPath), '.relay');
  const dbPath = join(workDir, 'state.db');
  const logPath = join(workDir, 'runs', `${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`);
  mkdirSync(dirname(logPath), { recursive: true });

  const engine = new Engine({
    maxTurns: config.maxTurns,
    turnTimeoutMs: config.turnTimeoutMs,
    workDir,
    dbPath,
    approvals: true,
  });
  for (const turn of engine.recovered.turns) {
    console.log(`  [${turn.agent}] turno ${turn.id} estava em andamento quando o motor parou: interrompido pelo reinicio`);
  }
  const approver = terminalHost(engine);
  for (const agent of config.agents) {
    const make = adapters[agent.adapter];
    if (!make) throw new Error(`adaptador desconhecido "${agent.adapter}" (agente ${agent.name})`);
    engine.addAgent({
      ...agent,
      adapter: make(),
      cwd: resolve(dirname(configPath), agent.cwd ?? '.'),
    });
    // The state remembers each agent's conversation; without --resume start a new one.
    if (!values.resume) engine.resetSession(agent.name);
  }

  engine.on((event) => {
    appendFileSync(logPath, `${JSON.stringify(event)}\n`);
    const line = render(event);
    if (line) console.log(line);
  });

  const to = values.to ?? config.agents[0]!.name;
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
  try {
    const answer = await engine.ask(USER, to, prompt);
    await engine.idle(); // Let any `send` still in flight finish.
    console.log(`\n=== resposta de ${to} ===\n${answer}`);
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
