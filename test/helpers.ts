import type { EngineEvent, ItemRecord, RequestRecord, TurnRecord } from '../src/types.ts';

type Approval = Extract<RequestRecord, { kind: 'approval' }>;
type Question = Extract<RequestRecord, { kind: 'question' }>;

/** The approval an event asks the host to decide, if it is one. */
export const approvalAsked = (event: EngineEvent): Approval | undefined =>
  event.type === 'request' && event.record.kind === 'approval' && event.record.status === 'pending'
    ? event.record
    : undefined;

/** The question an event asks the host to answer, if it is one. */
export const questionAsked = (event: EngineEvent): Question | undefined =>
  event.type === 'request' && event.record.kind === 'question' && event.record.status === 'pending'
    ? event.record
    : undefined;

export const approvalsAsked = (events: EngineEvent[]): Approval[] =>
  events.flatMap((event) => approvalAsked(event) ?? []);

export const questionsAsked = (events: EngineEvent[]): Question[] =>
  events.flatMap((event) => questionAsked(event) ?? []);

/** Each turn as it started (a running turn may be stored again, once it knows its conversation). */
export const turnsStarted = (events: EngineEvent[]): TurnRecord[] => {
  const seen = new Set<number>();
  return events.flatMap((event) => {
    if (event.type !== 'turn' || event.record.status !== 'running' || seen.has(event.record.id)) return [];
    seen.add(event.record.id);
    return [event.record];
  });
};

export const turnsEnded = (events: EngineEvent[]): TurnRecord[] =>
  events.flatMap((event) => (event.type === 'turn' && event.record.status !== 'running' ? [event.record] : []));

export const items = (events: EngineEvent[]): ItemRecord[] =>
  events.flatMap((event) => (event.type === 'item' ? [event.record] : []));
