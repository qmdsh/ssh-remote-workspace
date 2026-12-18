import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { defineTool, validateArgs } from '../lib/tool-def.js'

test('compiles the author DSL into plain JSON Schema', () => {
  const tool = defineTool({
    name: 'demo',
    description: 'demo tool',
    parameters: {
      path: { type: 'string', required: true, description: 'target' },
      limit: { type: 'integer' },
      mode: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { ok: { type: 'boolean', required: true } },
      },
      render: (_args, value) => [{ type: 'text', text: String(value.ok) }],
    },
    async execute() { return { ok: true } },
    presentCall: args => ({ card: 'generic', title: args.path }),
  })
  assert.deepEqual(tool.parameters, {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'target' },
      limit: { type: 'integer' },
      mode: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    },
    required: ['path', 'mode'],
  })
  assert.deepEqual(tool.output.schema, {
    type: 'object',
    additionalProperties: false,
    properties: { ok: { type: 'boolean' } },
    required: ['ok'],
  })
  assert.equal(tool.presentCall({ path: '/a', mode: null }).title, '/a')
  assert.equal(tool.presentCall({ path: 1, mode: null }), undefined)
})

test('validates arguments before execute', async () => {
  let calls = 0
  const tool = defineTool({
    name: 'demo',
    description: 'demo',
    parameters: {
      argv: { type: 'array', required: true, items: { type: 'string' } },
      flag: { type: 'boolean' },
    },
    output: { schema: { type: 'string' }, render: () => [] },
    async execute() { calls += 1; return 'ok' },
  })
  await tool.execute({ argv: ['ls', '-l'] }, {})
  await assert.rejects(tool.execute({ argv: ['ls', 1] }, {}), error => error.name === 'ToolArgsError')
  await assert.rejects(tool.execute({ flag: true }, {}), /required/)
  assert.equal(calls, 1)
  assert.deepEqual(validateArgs(tool.parameters, { argv: [] }), [])
})

test('plugin entry has no runtime import of DSH internals', () => {
  const source = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')
  assert.equal(/from\s+['"]@deepseek-ai\//.test(source), false)
})
