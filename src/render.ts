/** How `strelay` shows the engine's events on the terminal. */
import type { AgentModel, ApprovalDecision, EngineEvent, FailureKind, ScheduleRecord, TaskRecord, TurnRecord } from './types.ts';

export function short(value: unknown, max = 300): string {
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
  output: 'sem saida estruturada',
  unknown: 'desconhecido',
};

const DECISION_LABEL: Record<ApprovalDecision['type'], string> = {
  accept: '✓ permitido',
  acceptForSession: '✓ permitido nesta sessao',
  decline: '✗ negado',
  cancel: '✗ negado, turno cancelado',
};

const NOTICE_MARK = { info: 'i', warning: '!', error: '✗' } as const;

const TASK_LABEL: Record<Exclude<TaskRecord['status'], 'running'>, string> = {
  completed: 'concluida',
  failed: 'falhou',
  interrupted: 'interrompida',
  cancelled: 'cancelada',
};

function renderTask(task: TaskRecord): string {
  if (task.status === 'running') {
    return `  [tarefa ${task.id}] ${task.from} → ${task.to}${task.child ? ' (agente novo)' : ''}: ${short(task.text, 300)}`;
  }
  return `  [tarefa ${task.id}] ${TASK_LABEL[task.status]}: ${short(task.result ?? '', 300)}`;
}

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

function renderSchedule(schedule: ScheduleRecord, known: boolean): string | undefined {
  const head = `  [agendamento ${schedule.id}] ${schedule.agent}`;
  if (schedule.removed) return `${head}: removido`;
  if (!known) {
    const next = schedule.nextRunAt === undefined ? 'desligado' : `proximo em ${new Date(schedule.nextRunAt).toLocaleString('pt-BR')}`;
    return `${head} (${schedule.createdBy}, ${next}): ${short(schedule.text, 200)}`;
  }
  // A run that queued its message shows as the message.
  if (schedule.lastStatus === 'skipped') return `${head}: pulado: ${schedule.lastError ?? ''}`;
  if (schedule.lastStatus === 'failed') return `${head}: falhou: ${schedule.lastError ?? ''}`;
  return undefined;
}

/**
 * What the terminal shows of each event, as one line or nothing. Keeps what it
 * already announced: a running turn may come again (once it knows its conversation).
 */
export function createRenderer(): (event: EngineEvent) => string | undefined {
  const announced = new Set<number>();
  /** Tasks shown running, until they end: a record stored again (a new text) says nothing new. */
  const running = new Set<number>();
  /** Schedules already shown, with the run last shown of each: a record stored again for nothing new says nothing. */
  const schedules = new Map<number, string>();
  return (event) => {
    if (event.type === 'schedule') {
      const { id, lastRunAt, lastStatus, removed } = event.record;
      const mark = `${lastRunAt}/${lastStatus}/${removed}`;
      const seen = schedules.get(id);
      if (seen === mark) return undefined;
      schedules.set(id, mark);
      return renderSchedule(event.record, seen !== undefined);
    }
    if (event.type === 'task') {
      const { id, status, delivered } = event.record;
      if (status === 'running') {
        if (running.has(id)) return undefined;
        running.add(id);
      } else {
        running.delete(id);
        // An end is stored once with `delivered` false; stored again, it only says the result reached its delegator.
        if (delivered) return undefined;
      }
      return renderTask(event.record);
    }
    if (event.type === 'turn' && event.record.status === 'running') {
      if (announced.has(event.record.id)) return undefined;
      announced.add(event.record.id);
    } else if (event.type === 'turn') announced.delete(event.record.id);
    return render(event);
  };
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
      // "started" is the same message again, now taken by a turn; a task shows as a task.
      if (message.status === 'started' || message.kind === 'task') return undefined;
      const attached = message.attachments?.length
        ? ` [anexos: ${message.attachments.map((attachment) => short(attachment.name, 60)).join(', ')}]`
        : '';
      return `\n${message.from} → ${message.to} (${message.kind}): ${short(message.text, 600)}${attached}`;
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
      if (request.kind === 'secret') {
        return `  [${request.agent}] ${request.provided ? `segredo "${request.label}" entregue em arquivo` : `segredo "${request.label}" recusado`}`;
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

/** The catalog as `strelay models` prints it: one model per line. */
export function renderModels(models: AgentModel[]): string {
  if (models.length === 0) return '(o CLI nao listou nenhum modelo)';
  return models
    .map((model) => {
      const name = model.name && model.name !== model.id ? ` (${model.name})` : '';
      const efforts = model.efforts === undefined ? '' : `  esforco: ${model.efforts.join(', ') || 'nenhum'}`;
      const also = model.aliases?.length ? `  tambem: ${model.aliases.join(', ')}` : '';
      return `${model.default ? '*' : ' '} ${model.id}${name}${efforts}${also}`;
    })
    .join('\n');
}
