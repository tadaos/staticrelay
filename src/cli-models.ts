import { tmpdir } from 'node:os';
import { Engine } from './engine.ts';
import { renderModels } from './render.ts';
import type { AgentAdapter } from './types.ts';

export interface ModelsCommandIo {
  log(text: string): void;
  error(text: string): void;
  /** Where Ctrl+C comes from: `process` in the CLI. */
  signals: { on(event: 'SIGINT' | 'SIGTERM', listener: () => void): unknown; off(event: 'SIGINT' | 'SIGTERM', listener: () => void): unknown };
  usage: string;
}

/**
 * `strelay models <adapter>`: the probe, in an engine of its own that keeps
 * nothing. Ctrl+C stops the engine, which kills the probe's CLI and waits for
 * it to go, before the command ends (130); without that the CLI, started on its
 * own console group, would outlive it. The handlers stay until the command is
 * over: a signal during the stop waits for that stop (it has the cap of
 * `stop()`), instead of ending the process with the default action.
 */
export async function modelsCommand(
  name: string | undefined,
  adapters: Record<string, () => AgentAdapter>,
  io: ModelsCommandIo,
): Promise<number> {
  const make = name !== undefined && Object.hasOwn(adapters, name) ? adapters[name] : undefined;
  if (!make) {
    io.error(name === undefined ? io.usage : `adaptador desconhecido "${name}"; use ${Object.keys(adapters).join(' ou ')}`);
    return 2;
  }
  const engine = new Engine({ workDir: tmpdir() });
  let interrupted = false;
  const interrupt = () => {
    interrupted = true;
    void engine.stop();
  };
  io.signals.on('SIGINT', interrupt);
  io.signals.on('SIGTERM', interrupt);
  try {
    io.log(renderModels(await engine.refreshModels(make())));
    return 0;
  } catch (error) {
    if (interrupted) {
      io.error('interrompido');
      return 130;
    }
    io.error(`falhou: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  } finally {
    await engine.stop();
    io.signals.off('SIGINT', interrupt);
    io.signals.off('SIGTERM', interrupt);
  }
}
