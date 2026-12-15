// What the fake CLIs do with the engine's MCP server (the "relay" one), as a real
// agent would: call `request_secret` or `submit_output` and answer with what came back.
//   secret         asks for a secret; answers "length <n> file <path>" from the file, or "refused: <why>"
//   output <json>  hands <json> to submit_output; answers "accepted" or "refused: <why>"
// The action is the last line of the message itself, before any "[structured output]" part.
import { readFileSync } from 'node:fs';

export const actionOf = (prompt) => prompt.split('\n\n[structured output]')[0].split('\n').at(-1);

export const isRelayAction = (action) => action === 'secret' || action.startsWith('output ');

/** Runs a relay action against the server at `url`; resolves with the turn's answer. */
export async function relayAction(url, action) {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const client = new Client({ name: 'fake-cli', version: '0' });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(url)));
    if (action === 'secret') {
      const result = await client.callTool({ name: 'request_secret', arguments: { label: 'token', reason: 'to check\nit' } });
      const text = result.content[0].text;
      if (result.isError) return `refused: ${text}`;
      const path = /in the file (\S+)\. Use it/.exec(text)[1];
      return `length ${readFileSync(path, 'utf8').length} file ${path}`;
    }
    const result = await client.callTool({ name: 'submit_output', arguments: { json: action.slice('output '.length) } });
    return result.isError ? `refused: ${result.content[0].text}` : 'accepted';
  } catch (error) {
    return `refused: ${error instanceof Error ? error.message : String(error)}`;
  } finally {
    await client.close().catch(() => {});
  }
}
