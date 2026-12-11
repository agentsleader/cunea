import { Agent } from 'node:http';

export function createKeepAliveHttpAgent(): Agent {
  return new Agent({ keepAlive: true, keepAliveMsecs: 15_000, maxSockets: 4, maxFreeSockets: 4 });
}
