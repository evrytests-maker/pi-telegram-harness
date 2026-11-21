import { performance } from 'node:perf_hooks';
import { createPatternCompiler, CUSTOM_MATCH_BUDGET_MS, MAX_PATTERN_TOTAL_LENGTH } from './regex.js';

const allowed = new Set(['id', 'allOf', 'anyOf', 'noneOf', 'score', 'minOccurrences', 'windowMs', 'requireTarget', 'sources', 'minOcrConfidence']);

export function compileRules(input, options) {
  if (input === undefined) return [];
  const rules = typeof input === 'string' ? JSON.parse(input) : input;
  if (!Array.isArray(rules) || rules.length > 32) throw new TypeError('rules must be an array of at most 32 rules');
  const ids = new Set();
  const compilePattern = createPatternCompiler();
  let totalPatternLength = 0;
  return rules.map((rule) => {
    if (!rule || typeof rule !== 'object' || Array.isArray(rule)) throw new TypeError('Each rule must be an object');
    if (Object.keys(rule).some((key) => !allowed.has(key))) throw new TypeError('Unknown custom rule property');
    if (typeof rule.id !== 'string' || !/^[a-z][a-z0-9_-]{0,47}$/u.test(rule.id) || ids.has(rule.id)) {
      throw new TypeError('Custom rule id must be unique and match [a-z][a-z0-9_-]{0,47}');
    }
    ids.add(rule.id);
    const compiled = { id: rule.id };
    for (const field of ['allOf', 'anyOf', 'noneOf']) {
      const patterns = rule[field] ?? [];
      if (!Array.isArray(patterns) || patterns.length > 8) throw new TypeError(`${field} must contain at most 8 patterns`);
      compiled[field] = patterns.map((pattern) => {
        if (typeof pattern === 'string') totalPatternLength += pattern.length;
        if (totalPatternLength > MAX_PATTERN_TOTAL_LENGTH) throw new TypeError('Total custom pattern length exceeds 65536');
        try { return compilePattern(pattern); } catch { throw new TypeError(`Invalid regex pattern in rule ${rule.id}`); }
      });
    }
    if (!compiled.allOf.length && !compiled.anyOf.length) throw new TypeError('A rule needs allOf or anyOf');
    compiled.score = rule.score ?? 2;
    compiled.minOccurrences = rule.minOccurrences ?? 1;
    compiled.windowMs = rule.windowMs ?? options.windowMs;
    compiled.minOcrConfidence = rule.minOcrConfidence ?? options.minOcrConfidence;
    if (!Number.isFinite(compiled.score) || compiled.score <= 0 || compiled.score > 10) throw new TypeError('Rule score must be in (0, 10]');
    if (!Number.isInteger(compiled.minOccurrences) || compiled.minOccurrences < 1 || compiled.minOccurrences > 128) throw new TypeError('minOccurrences must be 1..128');
    if (!Number.isInteger(compiled.windowMs) || compiled.windowMs < 1 || compiled.windowMs > options.retentionMs) throw new TypeError('Rule windowMs must be within retentionMs');
    if (!Number.isFinite(compiled.minOcrConfidence) || compiled.minOcrConfidence < 0 || compiled.minOcrConfidence > 1) throw new TypeError('Rule minOcrConfidence must be 0..1');
    if (rule.requireTarget !== undefined && typeof rule.requireTarget !== 'boolean') throw new TypeError('requireTarget must be boolean');
    compiled.requireTarget = rule.requireTarget ?? false;
    compiled.sources = rule.sources ?? ['text'];
    if (!Array.isArray(compiled.sources) || compiled.sources.length < 1 || compiled.sources.length > 2
      || compiled.sources.some((source) => !['text', 'ocr'].includes(source))) throw new TypeError('sources must contain text and/or ocr');
    return compiled;
  });
}

export function matchRules(rules, sources, targetId) {
  const deadline = performance.now() + CUSTOM_MATCH_BUDGET_MS;
  const test = (pattern, source) => {
    if (!pattern.literal && source.text.length === 0) return false;
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw new Error('Custom regex matching budget exhausted');
    return pattern.test(pattern.literal ? source.regexText : source.text, Math.max(1, Math.ceil(remaining)));
  };
  try {
    return rules.filter((rule) => (!rule.requireTarget || targetId !== null) && sources.some((source) =>
      rule.sources.includes(source.source) && (source.regexText || source.text).length > 0
      && (source.source !== 'ocr' || (source.confidence !== null && source.confidence >= rule.minOcrConfidence))
      && rule.allOf.every((pattern) => test(pattern, source))
      && (!rule.anyOf.length || rule.anyOf.some((pattern) => test(pattern, source)))
      && !rule.noneOf.some((pattern) => test(pattern, source))))
      .map((rule) => rule.id);
  } catch {
    // A timeout is not a negative match: in particular it must never satisfy a
    // noneOf exclusion. Drop all custom matches for this observation, not builtins.
    return [];
  }
}
