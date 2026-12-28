/**
 * A time limit for the synchronous work of a base query: its filters as SQL, and the evaluation of its rows.
 *
 * The budget of a query counts AST nodes and the size of what they make, not the time spent inside one operation. A
 * native RegExp backtracks: `(a|a)*b` or `a*a*a*a*b` run for seconds or hours on a short text, on the server's main
 * thread, and no check of the pattern finds every such case (isSafeRegex refuses only the obvious ones). `vm` can
 * terminate a running script, a match included; the whole evaluation runs as one such script, which keeps the native
 * semantics of patterns and costs nothing per row. Every base is limited: looking for the bases that need it can be
 * misled.
 */
import vm from 'node:vm';
import { BaseBudgetError } from '../../shared/bases/evaluate.js';

/** The longest the server may stand still for one query of a base. */
export const BASE_QUERY_TIMEOUT_MS = 1000;

const sandbox: { run: (() => unknown) | null; result: unknown } = { run: null, result: undefined };
const context = vm.createContext(sandbox);
const script = new vm.Script('result = run()');

/** Runs the synchronous `run`; throws BaseBudgetError when it takes longer than `timeoutMs`. */
export function runWithTimeLimit<T>(run: () => T, timeoutMs = BASE_QUERY_TIMEOUT_MS): T {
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
