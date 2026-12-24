/**
 * Spots a model that keeps doing the same thing: the same call with the same
 * arguments several times IN A ROW, the same tool failing with the same error
 * in a row, or two calls alternating (A-B-A-B over the last four calls).
 * A successful write tool is progress and resets every counter, so a
 * read-after-each-write workflow never trips it. The first detection becomes a
 * hint inside the tool result; tools are switched off only when the SAME
 * signature is detected again after that hint.
 */

export interface LoopGuardOptions {
  repeatThreshold?: number;
  errorThreshold?: number;
  /** Names of tools that change something; a successful one resets the counters. */
  isWriteTool?: (toolName: string) => boolean;
}

export type LoopKind = 'repeat' | 'error' | 'oscillation';

export interface LoopVerdict {
  kind: LoopKind;
  action: 'hint' | 'stop';
  /** Text for the model (only for a hint). */
  hint?: string;
}

export interface LoopGuard {
  /** Records one finished call; returns a verdict when it completes a loop. */
  note(toolName: string, args: unknown, isError: boolean, content: string): LoopVerdict | null;
  readonly stopped: boolean;
  readonly hints: number;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

const REASONS: Record<LoopKind, string> = {
  repeat: 'the same arguments again',
  error: 'the same error again',
  oscillation: 'the same two calls in turn',
};

/** The tools that change something (mcp.ts MCP_WRITE_TOOL_NAMES): by their verbs, so this module stays free of the MCP server. */
const WRITE_TOOL_PATTERN =
  /^(create_|update_|edit_|move_|delete_|add_|reply_|save_|set_|rename_|convert_|publish_|board_ops$|journal_day$|resolve_comment$|folio_table_(insert|update|move|delete|add|create|save))/;

export function createLoopGuard(options: LoopGuardOptions = {}): LoopGuard {
  const repeatThreshold = options.repeatThreshold ?? 3;
  const errorThreshold = options.errorThreshold ?? 3;
  const isWriteTool = options.isWriteTool ?? ((name: string) => WRITE_TOOL_PATTERN.test(name));
  const recent: string[] = [];
  let lastSignature = '';
  let repeatCount = 0;
  let lastErrorSignature = '';
  let errorCount = 0;
  /** Signatures that already got their hint. */
  const hinted = new Set<string>();
  let hints = 0;
  let stopped = false;

  const reset = (): void => {
    recent.length = 0;
    lastSignature = '';
    repeatCount = 0;
    lastErrorSignature = '';
    errorCount = 0;
  };

  return {
    get stopped() { return stopped; },
    get hints() { return hints; },
    note(toolName, args, isError, content) {
      if (stopped) return null;
      if (!isError && isWriteTool(toolName)) {
        reset();
        return null;
      }
      const signature = `${toolName} ${canonical(args)}`;
      repeatCount = signature === lastSignature ? repeatCount + 1 : 1;
      lastSignature = signature;
      recent.push(signature);
      if (recent.length > 4) recent.shift();

      let kind: LoopKind | null = null;
      if (isError) {
        const errorSignature = `${toolName} ! ${content.slice(0, 200)}`;
        errorCount = errorSignature === lastErrorSignature ? errorCount + 1 : 1;
        lastErrorSignature = errorSignature;
        if (errorCount >= errorThreshold) kind = 'error';
      } else {
        lastErrorSignature = '';
        errorCount = 0;
      }
      if (!kind && repeatCount >= repeatThreshold) kind = 'repeat';
      if (!kind && recent.length === 4) {
        const [a, b, c, d] = recent;
        if (a === c && b === d && a !== b) kind = 'oscillation';
      }
      if (!kind) return null;

      // What is being repeated: the call itself, or for an error the same failure of the same tool.
      const loopKey = `${kind} ${kind === 'error' ? lastErrorSignature : kind === 'oscillation' ? [...recent].sort().join('|') : signature}`;
      hints += 1;
      if (hinted.has(loopKey)) {
        stopped = true;
        return { kind, action: 'stop' };
      }
      hinted.add(loopKey);
      // Give the model a clean slate to act on the hint.
      reset();
      return {
        kind,
        action: 'hint',
        hint: `[System note, not from the tool] You are calling "${toolName}" with ${REASONS[kind]}. Change your approach: use different arguments or another tool, or answer from what you already have.`,
      };
    },
  };
}
