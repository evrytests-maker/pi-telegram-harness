import { createContext, Script } from 'node:vm';
import { re } from './text.js';

export const MAX_PATTERN_LENGTH = 8192;
export const MAX_PATTERN_TOTAL_LENGTH = 65536;
export const CUSTOM_MATCH_BUDGET_MS = 25;
const COMPILE_TIMEOUT_MS = 50;
const compileScript = new Script('patterns.push(new RegExp(source, flags)) - 1');
const clearScript = new Script('/(?:)/.test("")');
const testScript = new Script(`(() => {
  try { patterns[index].lastIndex = 0; return patterns[index].test(input); }
  finally { /(?:)/.test(""); }
})()`);

// Only fixed scripts execute here, never user-supplied JavaScript. RegExp runs in
// the context so V8's interrupt can stop catastrophic backtracking synchronously.
// The caller also limits the total matching time across all rules in a message.
export function createPatternCompiler() {
  let context;
  return (pattern) => {
    if (typeof pattern !== 'string' || pattern.length < 1 || pattern.length > MAX_PATTERN_LENGTH) {
      throw new TypeError(`Pattern length must be 1..${MAX_PATTERN_LENGTH}`);
    }
    if (!pattern.startsWith('/')) {
      const expression = re(pattern);
      return { literal: false, test: (text) => expression.test(text) };
    }
    const delimiter = pattern.lastIndexOf('/');
    if (delimiter === 0) throw new TypeError('Regex literal needs a closing slash');
    const source = pattern.slice(1, delimiter);
    const flags = pattern.slice(delimiter + 1);
    if (!/^[dgimsuvy]*$/u.test(flags) || new Set(flags).size !== flags.length) {
      throw new TypeError('Invalid or duplicate JavaScript regex flags');
    }
    context ??= createContext({ patterns: [] }, { codeGeneration: { strings: false, wasm: false } });
    context.source = source;
    context.flags = flags;
    let index;
    try { index = compileScript.runInContext(context, { timeout: COMPILE_TIMEOUT_MS }); }
    finally { delete context.source; delete context.flags; }
    return {
      literal: true,
      test(text, timeoutMs) {
        context.index = index;
        context.input = text;
        try { return testScript.runInContext(context, { timeout: timeoutMs }); }
        catch (error) {
          // Timeout interrupts script finally blocks too. Clear legacy RegExp
          // input/$1 statics in a fresh execution so they cannot retain chat text.
          clearScript.runInContext(context, { timeout: COMPILE_TIMEOUT_MS });
          throw error;
        }
        finally { delete context.index; delete context.input; }
      },
    };
  };
}
