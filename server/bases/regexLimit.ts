/**
 * A time limit for queries of bases that hold a regular expression.
 *
 * A native RegExp backtracks: `(a|a)*b` or `a*a*a*a*b` run for seconds or hours on a short text, on the server's
 * main thread, and no check of the pattern finds every such case (isSafeRegex refuses only the obvious ones). The
 * budget of a query counts AST nodes, so it does not see the time spent inside one match. `vm` can terminate a
 * running script, a match included; the whole evaluation runs as one such script, which keeps the native semantics
 * of patterns and costs nothing per row. A query without a regular expression is not limited here.
 */
import vm from 'node:vm';
import { BaseBudgetError } from '../../shared/bases/evaluate.js';
import { parseExpr } from '../../shared/bases/expr.js';

/** The longest the server may stand still for one query of a base with a regular expression. */
export const REGEX_QUERY_TIMEOUT_MS = 1000;

const sandbox: { run: (() => unknown) | null; result: unknown } = { run: null, result: undefined };
const context = vm.createContext(sandbox);
const script = new vm.Script('result = run()');

/** Whether the parsed expression holds a regex literal anywhere. */
function hasRegexNode(node: unknown): boolean {
  if (!node || typeof node !== 'object') return false;
  if ((node as { type?: unknown }).type === 'regex') return true;
  return Object.values(node).some(hasRegexNode);
}

/** Whether any string of the base's config is an expression with a regular expression in it. YAML aliases make it a graph: `seen` visits each object once. */
export function usesRegex(value: unknown, seen = new Set<object>()): boolean {
  if (typeof value === 'string') {
    if (!value.includes('/')) return false;
    try {
      return hasRegexNode(parseExpr(value));
    } catch {
      return false; // not an expression: it is never evaluated
    }
  }
  if (!value || typeof value !== 'object' || seen.has(value)) return false;
  seen.add(value);
  return Object.values(value).some((v) => usesRegex(v, seen));
}

/**
 * Runs the synchronous evaluation `run` of `config`; throws BaseBudgetError when a base with a regular expression
 * takes longer than `timeoutMs`.
 */
export function runWithRegexLimit<T>(config: unknown, run: () => T, timeoutMs = REGEX_QUERY_TIMEOUT_MS): T {
  if (!usesRegex(config)) return run();
  sandbox.run = run;
  try {
    script.runInContext(context, { timeout: timeoutMs });
    return sandbox.result as T;
  } catch (err) {
    if ((err as { code?: string } | null)?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw new BaseBudgetError();
    throw err;
  } finally {
    sandbox.run = null;
    sandbox.result = undefined;
  }
}
