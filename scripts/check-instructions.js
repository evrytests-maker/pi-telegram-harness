import { buildPrompt } from '../src/prompt.js';
import { loadToolInstructions } from '../src/tool-instructions.js';

const prompt = buildPrompt(process.env);
console.log(`Instructions: ${prompt.directory}`);
console.log(`System prompt + assistant prefill: ${prompt.tokens} / 2000 tokens (cl100k_base)`);
console.log(`Tool descriptions validated: ${Object.keys(loadToolInstructions(process.env)).join(', ')}`);
