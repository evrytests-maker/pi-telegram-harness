import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_INSTRUCTIONS_DIR } from '../src/prompt.js';
import { loadToolInstructions, defineTool } from '../src/tool-instructions.js';

test('tool descriptions and parameter help are editable and reloaded, but schemas remain code-controlled', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'pi-tools-test-'));
  try {
    const data = JSON.parse(readFileSync(join(DEFAULT_INSTRUCTIONS_DIR, 'tools.json'), 'utf8'));
    const save = () => writeFileSync(join(directory, 'tools.json'), JSON.stringify(data));
    save();
    const config = { INSTRUCTIONS_DIR: directory };
    assert.equal(Object.keys(loadToolInstructions(config)).length, 15);
    data.ping_admin.label = 'Новое название';
    data.ping_admin.description = 'EDITED_TOOL_PROMPT';
    data.ping_admin.parameters.category = 'EDITED_ARGUMENT_PROMPT';
    save();
    const instructions = loadToolInstructions(config);
    const tool = defineTool(instructions, 'ping_admin', { category: { type: 'string', enum: ['review'] } }, ['category'], async () => ({ notified: true }));
    assert.equal(tool.description, 'EDITED_TOOL_PROMPT');
    assert.equal(tool.label, 'Новое название');
    assert.equal(tool.parameters.properties.category.description, 'EDITED_ARGUMENT_PROMPT');
    assert.deepEqual(tool.parameters.properties.category.enum, ['review']);
    assert.equal(tool.parameters.additionalProperties, false);
    assert.equal(JSON.parse((await tool.execute('id', { category: 'review' })).content[0].text).notified, true);
    data.ping_admin.parameters.chatId = 'Cannot change chat scope through JSON'; save();
    assert.throws(() => loadToolInstructions(config), /Invalid tools.json/);
    delete data.ping_admin.parameters.chatId;
    data.ping_admin.description = ''; save();
    assert.throws(() => loadToolInstructions(config), /Invalid tools.json/);
    writeFileSync(join(directory, 'tools.json'), '{');
    assert.throws(() => loadToolInstructions(config), /Cannot load tool instructions/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
