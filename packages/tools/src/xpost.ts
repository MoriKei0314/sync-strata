import { fileURLToPath } from 'node:url';
import {
  McpClient,
  clampMcpTimeoutMs,
  DEFAULT_MCP_TIMEOUT_MS,
} from './mcp-client.js';
import type { ToolExecutorFn } from './registry.js';

/** Public B.A.N.T.O.H. tool name -> x-post-reader MCP tool name. */
export const XPOST_TOOL_MAP = {
  'xpost.tweet': 'get_tweet',
  'xpost.replies': 'get_replies',
  'xpost.thread': 'get_thread',
  'xpost.timeline': 'get_timeline',
  'xpost.media': 'get_media',
  'xpost.followers': 'get_followers',
  'xpost.following': 'get_following',
  'xpost.user': 'get_user',
  'xpost.trending': 'get_trending',
  'xpost.search': 'search',
  'xpost.search_users': 'search_users',
} as const;

type XpostToolName = keyof typeof XPOST_TOOL_MAP;

/**
 * Keep the public argument names identical to server.py.  Apart from making
 * the tool schemas easier to share, this lets the executor forward arguments
 * without a second, drift-prone translation layer.
 */
const XPOST_ARGUMENTS: Record<XpostToolName, readonly string[]> = {
  'xpost.tweet': ['url_or_id'],
  'xpost.replies': ['url_or_id', 'count'],
  'xpost.thread': ['url_or_id', 'count'],
  'xpost.timeline': ['handle', 'count'],
  'xpost.media': ['handle', 'count'],
  'xpost.followers': ['handle', 'count'],
  'xpost.following': ['handle', 'count'],
  'xpost.user': ['handle'],
  'xpost.trending': ['count'],
  'xpost.search': ['query', 'count'],
  'xpost.search_users': ['query', 'count'],
};

function xpostEnabled(env: NodeJS.ProcessEnv): boolean {
  return env.BANTOH_XPOST?.trim() === '1';
}

function parseArgsOverride(raw: string | undefined): string[] | undefined {
  const value = raw?.trim();
  if (!value) return undefined;

  try {
    const parsed: unknown = JSON.parse(value);
    if (Array.isArray(parsed) && parsed.every((item) => typeof item === 'string')) {
      return parsed;
    }
  } catch {
    // Also accept a simple whitespace-separated argument list, like REA.
  }

  return value.split(/\s+/).filter(Boolean);
}

function forwardedArguments(name: XpostToolName, input: Record<string, unknown>): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  for (const key of XPOST_ARGUMENTS[name]) {
    if (input[key] !== undefined) output[key] = input[key];
  }
  return output;
}

function stringify(value: unknown): string {
  if (typeof value === 'string') return value;
  const encoded = JSON.stringify(value, null, 2);
  return encoded === undefined ? String(value) : encoded;
}

/** Format MCP text/structured content without discarding server-side errors. */
function formatResult(result: unknown): string {
  if (!result || typeof result !== 'object') return stringify(result);

  const response = result as {
    content?: unknown;
    structuredContent?: unknown;
    isError?: unknown;
  };
  const text = Array.isArray(response.content)
    ? response.content
        .map((block) => {
          if (typeof block === 'string') return block;
          if (block && typeof block === 'object' && 'text' in block) {
            const value = (block as { text?: unknown }).text;
            return typeof value === 'string' ? value : '';
          }
          return '';
        })
        .filter(Boolean)
        .join('\n')
    : '';
  const body = response.structuredContent !== undefined
    ? stringify(response.structuredContent)
    : text || stringify(result);

  return response.isError === true ? `x-post-reader MCP error:\n${body}` : body;
}

/**
 * Build executors in the same name -> function shape as reaToolsFromEnv.
 * Nothing is spawned while the feature is disabled or tools are registered.
 */
export function xpostToolsFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): Record<string, ToolExecutorFn> {
  if (!xpostEnabled(env)) return {};

  const command = env.BANTOH_XPOST_COMMAND?.trim() || 'python3';
  const args = parseArgsOverride(env.BANTOH_XPOST_ARGS)
    ?? [fileURLToPath(new URL('../../../vendor/x-post-reader/mcp/server.py', import.meta.url))];
  const timeoutMs = clampMcpTimeoutMs(
    env.BANTOH_XPOST_TIMEOUT_MS ?? DEFAULT_MCP_TIMEOUT_MS,
  );
  const executors: Record<string, ToolExecutorFn> = {};

  for (const name of Object.keys(XPOST_TOOL_MAP) as XpostToolName[]) {
    executors[name] = async (input: Record<string, unknown>) => {
      const client = new McpClient({
        command,
        args,
        env: { ...process.env, ...env },
      });

      try {
        const result = await client.callTool(
          XPOST_TOOL_MAP[name],
          forwardedArguments(name, input),
          timeoutMs,
        );
        return formatResult(result);
      } finally {
        await client.close();
      }
    };
  }

  return executors;
}
