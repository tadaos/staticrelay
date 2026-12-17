import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PROTOCOL_VERSION, type ConnectionFile, type Methods, type PairedClient, type ServerFrame } from './protocol.ts';

export interface ClientsCommandArgs {
  action?: string;
  /** The device's id, for `revoke` and `set-permissions`. */
  id?: string;
  /** Folder whose `.relay/server.json` says where the server is. */
  dir: string;
  /** `read,send,respond`, for `invite` and `set-permissions`. */
  permissions?: string;
  label?: string;
  /** Read the owner's token from stdin instead of `server.json`. */
  tokenStdin?: boolean;
}

export interface ClientsCommandIo {
  log(text: string): void;
  error(text: string): void;
  /** The first line of stdin, when the token comes that way. */
  readToken(): Promise<string>;
  usage: string;
}

/** A pairing code in two groups of four, easier to read aloud; the server takes it either way. */
const grouped = (code: string) => `${code.slice(0, 4)}-${code.slice(4)}`;

const when = (ms: number) => new Date(ms).toLocaleString('pt-BR');

function describe(client: PairedClient, now: number): string {
  const state = client.expiresAt <= now ? 'vencida' : `vence ${when(client.expiresAt)}`;
  return `${client.id}  ${client.label ?? '(sem rotulo)'}  ${client.permissions.join(',')}  ${state}`;
}

/** One request to the server, as the owner; the connection closes after it. */
async function ownerCall<M extends keyof Methods>(
  port: number,
  token: string,
  method: M,
  params: Methods[M]['params'],
): Promise<Methods[M]['result']> {
  const socket = new WebSocket(`ws://127.0.0.1:${port}`);
  try {
    await new Promise<void>((res, rej) => {
      socket.onopen = () => res();
      socket.onerror = () => rej(new Error(`o servidor nao responde em 127.0.0.1:${port}`));
    });
    let next = 1;
    const call = <N extends keyof Methods>(name: N, given: Methods[N]['params']) =>
      new Promise<Methods[N]['result']>((res, rej) => {
        const id = next++;
        socket.onmessage = (message) => {
          const frame = JSON.parse(String(message.data)) as ServerFrame;
          if ('stream' in frame || frame.id !== id) return;
          if ('error' in frame) rej(new Error(`${frame.error.code}: ${frame.error.message}`));
          else res(frame.result as Methods[N]['result']);
        };
        socket.onclose = () => rej(new Error('o servidor fechou a conexao'));
        socket.send(JSON.stringify({ id, method: name, params: given }));
      });
    await call('auth', { token, protocol: PROTOCOL_VERSION });
    return await call(method, params);
  } finally {
    socket.close();
  }
}

/**
 * `strelay clients <invite|list|revoke|set-permissions|cancel-invite>`: the
 * owner manages paired devices through the local listener of a running
 * server. The pairing code shows only here, in this command's output.
 */
export async function clientsCommand(args: ClientsCommandArgs, io: ClientsCommandIo): Promise<number> {
  const actions = ['invite', 'list', 'revoke', 'set-permissions', 'cancel-invite'];
  if (!args.action || !actions.includes(args.action)) {
    io.error(io.usage);
    return 2;
  }
  if ((args.action === 'revoke' || args.action === 'set-permissions') && !args.id) {
    io.error(`strelay clients ${args.action} precisa do id do aparelho (veja strelay clients list)`);
    return 2;
  }
  if (args.action === 'set-permissions' && !args.permissions) {
    io.error('strelay clients set-permissions precisa de --permissions (por exemplo read,send)');
    return 2;
  }
  const path = join(args.dir, '.relay', 'server.json');
  let connection: ConnectionFile;
  try {
    connection = JSON.parse(readFileSync(path, 'utf8')) as ConnectionFile;
  } catch {
    io.error(`nenhum servidor encontrado: ${path} nao existe (suba o strelay serve nessa pasta, ou use --dir)`);
    return 1;
  }
  const token = args.tokenStdin ? (await io.readToken()).trim() : connection.token;
  if (!token) {
    io.error('o server.json nao tem o token (o servidor recebeu o dele pelo stdin): use --token-stdin');
    return 2;
  }
  const permissions = args.permissions
    ?.split(',')
    .map((permission) => permission.trim())
    .filter(Boolean) as Methods['client.invite']['params']['permissions'];
  try {
    switch (args.action) {
      case 'invite': {
        const { code, expiresAt } = await ownerCall(connection.port, token, 'client.invite', {
          ...(permissions ? { permissions } : {}),
          ...(args.label !== undefined ? { label: args.label } : {}),
        });
        io.log(`codigo de pareamento: ${grouped(code)}`);
        io.log(`vale uma vez, ate ${when(expiresAt)}; um convite novo ou cancel-invite o invalida`);
        io.log(`permissoes: ${(permissions ?? ['read']).join(',')}`);
        return 0;
      }
      case 'cancel-invite': {
        const { cancelled } = await ownerCall(connection.port, token, 'client.inviteCancel', {});
        io.log(cancelled ? 'convite cancelado' : 'nao havia convite pendente');
        return 0;
      }
      case 'list': {
        const { clients } = await ownerCall(connection.port, token, 'client.list', {});
        if (clients.length === 0) io.log('nenhum aparelho pareado');
        for (const client of clients) io.log(describe(client, Date.now()));
        return 0;
      }
      case 'revoke': {
        const { revoked } = await ownerCall(connection.port, token, 'client.revoke', { clientId: args.id! });
        if (!revoked) {
          io.error(`aparelho desconhecido: ${args.id}`);
          return 1;
        }
        io.log(`acesso de ${args.id} revogado; as conexoes dele foram fechadas`);
        return 0;
      }
      default: {
        const { client } = await ownerCall(connection.port, token, 'client.setPermissions', {
          clientId: args.id!,
          permissions: permissions!,
        });
        io.log(describe(client, Date.now()));
        io.log('as conexoes dele foram fechadas: ele entra de novo com as permissoes novas');
        return 0;
      }
    }
  } catch (error) {
    io.error(`falhou: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}
