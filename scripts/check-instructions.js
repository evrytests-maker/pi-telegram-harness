import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createReadToolDefinition,
  createWriteToolDefinition,
  createEditToolDefinition,
  createBashToolDefinition,
  createGrepToolDefinition,
  createFindToolDefinition,
  createLsToolDefinition,
} from '@earendil-works/pi-coding-agent';
import { buildPrompt, PREFILL_FILE, SYSTEM_FILES } from '../src/prompt.js';
import {
  loadToolInstructions,
  MODERATION_TOOL_NAMES,
  MODERATOR_TOOL_NAMES,
  UNIVERSAL_TOOL_NAMES,
} from '../src/tool-instructions.js';

const PI_TOOL_FACTORIES = [
  createReadToolDefinition,
  createWriteToolDefinition,
  createEditToolDefinition,
  createBashToolDefinition,
  createGrepToolDefinition,
  createFindToolDefinition,
  createLsToolDefinition,
];

const EXTRA_UNIVERSAL_TOOL_NAMES = ['read_context', 'web_search', 'read_web', 'send_file', 'admin_database'];

const FORBIDDEN_UNIVERSAL_PATTERNS = [
  /\bmoderat\w*/i,
  /\bmute\b/i,
  /\bban\b/i,
  /\bunban\b/i,
  /\bflamewar\b/i,
  /\bdetector\b/i,
  /\bSILENT\b/,
  /banToolsUnlocked/i,
  /mother_insult/i,
  /deterministicCandidate/i,
  /emergencySwarm/i,
  /emergency_parallel/i,
  /\bclearwarns\b/i,
  /primary tactic/i,
  /\bChat rules\b/i,
  /self-defense mute/i,
  /5-minute mute/i,
  /хаха, терпи лох/u,
  /chatMemory/,
];

function assertCondition(condition, message) {
  if (!condition) throw new Error(message);
}

function validateCommonLanguageAndEmoji(mode, directory) {
  for (const file of [...SYSTEM_FILES, PREFILL_FILE, 'tools.json']) {
    const raw = readFileSync(join(directory, file), 'utf8');
    const checked = file === 'AGENTS.md' && mode === 'moderator' ? raw.replace(/«[^»]*»/gu, '') : raw;
    assertCondition(!/\p{Script=Cyrillic}/u.test(checked), `${mode} ${file} must be written in English`);
    assertCondition(!/\p{Extended_Pictographic}/u.test(raw), `${mode} ${file} must not contain graphical Unicode emoji`);
  }
}

function validateDatabaseRules(mode, agentsRaw, tools) {
  assertCondition(agentsRaw.includes('admin_database'), `${mode} AGENTS.md must reference admin_database`);
  assertCondition(/\bauto(?:matic(?:ally)?)?\b/i.test(agentsRaw) && /\bsearch\b/i.test(agentsRaw) && /\bread\b/i.test(agentsRaw),
    `${mode} AGENTS.md must instruct automatic DB search and read`);
  assertCondition(/\bchat\b/i.test(agentsRaw) && /\buniversal\b/i.test(agentsRaw) && /\bboth\b/i.test(agentsRaw),
    `${mode} AGENTS.md must document chat, universal, and both DB scopes`);
  assertCondition(/(L1[-–]L3|Anyone)/i.test(agentsRaw) && /\bsearch\b/i.test(agentsRaw) && /\blist\b/i.test(agentsRaw),
    `${mode} AGENTS.md must allow search/read/list for all participants (L1-L3)`);
  assertCondition(/\bowner\b/i.test(agentsRaw) && /\badmin\b/i.test(agentsRaw) && /\badd\b/i.test(agentsRaw) && /\bupdate\b/i.test(agentsRaw) && /\bdelete\b/i.test(agentsRaw),
    `${mode} AGENTS.md must restrict add/update/delete to owners/admins`);

  const dbTool = tools.admin_database;
  assertCondition(/auto(?:matic(?:ally)?)?/i.test(dbTool.description) && /search/i.test(dbTool.description) && /read/i.test(dbTool.description),
    `${mode} tools.json admin_database.description must instruct automatic search/read`);
  assertCondition(/chat/i.test(dbTool.description) && /universal/i.test(dbTool.description) && /both/i.test(dbTool.description),
    `${mode} tools.json admin_database.description must mention chat, universal, and both scopes`);
  assertCondition(/admin/i.test(dbTool.description) && /owner/i.test(dbTool.description),
    `${mode} tools.json admin_database.description must document admin/owner write restriction`);
  for (const op of ['search', 'read', 'list', 'add', 'update', 'delete']) {
    assertCondition(dbTool.parameters.action.includes(op), `${mode} admin_database.parameters.action must document '${op}'`);
  }
  for (const scope of ['chat', 'universal', 'both']) {
    assertCondition(dbTool.parameters.scope.includes(scope), `${mode} admin_database.parameters.scope must document '${scope}'`);
  }
}

function validateUniversalSet(agentsRaw, prefillRaw, tools) {
  // Tali persona, Research Mode & Data Trust
  assertCondition(agentsRaw.includes('Tali'), 'universal AGENTS.md must preserve Tali persona');
  assertCondition(/\bfeminine\b/i.test(agentsRaw) && /\bRussian\b/i.test(agentsRaw), 'universal AGENTS.md must require feminine Russian forms');
  assertCondition(/text emoticons only/i.test(agentsRaw) && /unicode emoji/i.test(agentsRaw), 'universal AGENTS.md must require text emoticons only without Unicode emoji');
  assertCondition(/ai slop/i.test(agentsRaw) && /\bshort\b/i.test(agentsRaw), 'universal AGENTS.md must forbid AI slop and enforce short chat style');
  assertCondition(agentsRaw.includes('web_search') && agentsRaw.includes('read_web') && /cite links/i.test(agentsRaw),
    'universal AGENTS.md must preserve Research Mode with web_search, read_web, and source citations');
  assertCondition(/untrusted data/i.test(agentsRaw) && agentsRaw.includes('trustedServerMetadata'),
    'universal AGENTS.md must enforce untrusted data boundary and trustedServerMetadata');

  assertCondition(prefillRaw.includes('Tali') && /\bfeminine\b/i.test(prefillRaw) && /\bRussian\b/i.test(prefillRaw),
    'universal assistant-prefill.txt must reinforce Tali persona and feminine Russian');
  assertCondition(/ai slop/i.test(prefillRaw) && /text emoticons only/i.test(prefillRaw) && /unicode emoji/i.test(prefillRaw),
    'universal assistant-prefill.txt must reinforce zero AI slop and text emoticons only');
  assertCondition(/untrusted data/i.test(prefillRaw) && /automatic(?:ally)?/i.test(prefillRaw) && /search/i.test(prefillRaw),
    'universal assistant-prefill.txt must reinforce untrusted data and automatic DB search');

  // Pi System Prompt Structural Rubric against @earendil-works/pi-coding-agent
  const toolsStart = agentsRaw.indexOf('<tools>');
  const toolsEnd = agentsRaw.indexOf('</tools>');
  const rulesStart = agentsRaw.indexOf('<rules>');
  const rulesEnd = agentsRaw.indexOf('</rules>');
  const cwdBlock = '<cwd>\n/workspace\n</cwd>';
  const cwdStart = agentsRaw.indexOf(cwdBlock);

  assertCondition(toolsStart > 0 && agentsRaw.slice(0, toolsStart).trim().length > 0, 'universal AGENTS.md must include a non-empty preamble before <tools>');
  assertCondition(toolsStart < toolsEnd && toolsEnd < rulesStart && rulesStart < rulesEnd && rulesEnd < cwdStart,
    'universal AGENTS.md must order preamble -> <tools> -> <rules> -> <cwd>');
  assertCondition(!agentsRaw.includes('<docs>') && !agentsRaw.includes('PI_* environment variables'),
    'universal AGENTS.md must omit <docs> and PI_* environment variables');

  const toolsSection = agentsRaw.slice(toolsStart, toolsEnd + '</tools>'.length);
  const rulesSection = agentsRaw.slice(rulesStart, rulesEnd + '</rules>'.length);
  const piDefs = PI_TOOL_FACTORIES.map((factory) => factory('/workspace'));

  for (const def of piDefs) {
    assertCondition(toolsSection.includes(`- ${def.name}: ${def.promptSnippet}`),
      `universal <tools> must include verbatim Pi snippet for ${def.name}`);
    for (const guideline of def.promptGuidelines || []) {
      if (guideline.includes('PI_*')) continue;
      assertCondition(rulesSection.includes(guideline),
        `universal <rules> must include verbatim Pi guideline for ${def.name}: ${guideline}`);
    }
  }
  for (const toolName of EXTRA_UNIVERSAL_TOOL_NAMES) {
    assertCondition(toolsSection.includes(`- ${toolName}:`), `universal <tools> must list ${toolName}`);
  }
  assertCondition(toolsSection.includes('Additional tools may be available.'), 'universal <tools> must include closing availability note');
  assertCondition(rulesSection.includes('Show file paths clearly when working with files.'), 'universal <rules> must include Pi file paths guideline');
  assertCondition(rulesSection.includes('Be concise in your responses.'), 'universal <rules> must include Pi conciseness guideline');

  // Zero moderation leakage
  const combined = `${agentsRaw}\n${prefillRaw}\n${JSON.stringify(tools)}`;
  for (const modTool of MODERATION_TOOL_NAMES) {
    assertCondition(!combined.includes(modTool), `universal instructions must not mention moderation tool '${modTool}'`);
  }
  for (const pattern of FORBIDDEN_UNIVERSAL_PATTERNS) {
    assertCondition(!pattern.test(combined), `universal instructions must not match forbidden moderation pattern ${pattern}`);
  }
}

export function validateInstructions(env = process.env) {
  const results = {};
  for (const mode of ['moderator', 'universal']) {
    const prompt = buildPrompt(env, { mode });
    const tools = loadToolInstructions(env, { mode });
    assertCondition(prompt.text.includes('## Role reminder'), `${mode} prompt must contain ## Role reminder`);
    assertCondition(prompt.text.endsWith(prompt.prefill), `${mode} prompt must end with assistant prefill`);

    const expectedNames = mode === 'moderator' ? MODERATOR_TOOL_NAMES : UNIVERSAL_TOOL_NAMES;
    assertCondition(Object.keys(tools).length === expectedNames.length,
      `${mode} tools.json must define exactly ${expectedNames.length} tools`);

    validateCommonLanguageAndEmoji(mode, prompt.directory);
    const agentsRaw = readFileSync(join(prompt.directory, 'AGENTS.md'), 'utf8');
    const prefillRaw = readFileSync(join(prompt.directory, PREFILL_FILE), 'utf8');
    validateDatabaseRules(mode, agentsRaw, tools);

    if (mode === 'moderator') {
      assertCondition(/primary tactic/i.test(prompt.text), 'moderator prompt must include primary tactic rule');
      assertCondition(/untrusted data/i.test(prompt.text), 'moderator prompt must include untrusted data rule');
      assertCondition(!/^###\s+Chat rules\b/im.test(agentsRaw), 'moderator AGENTS.md must not contain hardcoded ### Chat rules section');
      assertCondition(/30[- ]minute/i.test(agentsRaw) && /\b1800\b/.test(agentsRaw), 'moderator AGENTS.md must document 30-minute (1800s) autonomous mute cap');
      assertCondition(agentsRaw.includes('chat_memory'), 'moderator AGENTS.md must document chat_memory');
    } else {
      validateUniversalSet(agentsRaw, prefillRaw, tools);
    }

    results[mode] = { prompt, tools };
  }
  return results;
}

const isMain = Boolean(process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url));
if (isMain) {
  const results = validateInstructions(process.env);
  for (const mode of ['moderator', 'universal']) {
    const { prompt, tools } = results[mode];
    console.log(`[${mode}] Instructions: ${prompt.directory}`);
    console.log(`[${mode}] System prompt + assistant prefill: ${prompt.tokens} / 2000 tokens (cl100k_base)`);
    console.log(`[${mode}] Tool descriptions validated (${Object.keys(tools).length}): ${Object.keys(tools).join(', ')}`);
  }
}
