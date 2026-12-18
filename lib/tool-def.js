/**
 * Local replacement for `defineTool` from `@deepseek-ai/dsh-tools`.
 *
 * DSH does not link its internal packages into a profile's node_modules, so a
 * third-party bundle cannot import `@deepseek-ai/dsh-tools` at runtime
 * (ERR_MODULE_NOT_FOUND kills the plugin at enable time). `defineTool` only
 * compiles the author-facing schema DSL into plain JSON Schema and wraps the
 * execute body with argument validation, so this module reproduces that
 * contract for the subset the plugin uses. The output is a regular tool
 * definition accepted by `ctx.tools.register`.
 */

const ANNOTATION_KEYS = ['description', 'title', 'default', 'examples']

function authorError(message) {
  const error = new TypeError(message)
  error.name = 'JsonSchemaError'
  return error
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function copyAnnotations(source, target) {
  for (const key of ANNOTATION_KEYS) {
    if (Object.hasOwn(source, key)) target[key] = source[key]
  }
}

function compilePropertyMap(input, path) {
  if (!isRecord(input)) throw authorError(`${path} must be an object of value schemas`)
  const compiled = { properties: {} }
  const required = []
  for (const [key, property] of Object.entries(input)) {
    if (!isRecord(property)) throw authorError(`${path}.${key} must be a value schema object`)
    if (Object.hasOwn(property, 'required') && property.required !== true) {
      throw authorError(`${path}.${key}.required must be true when present`)
    }
    if (property.required === true) required.push(key)
    Object.defineProperty(compiled.properties, key, {
      value: compileValue(property, `${path}.${key}`, true),
      enumerable: true,
      configurable: true,
      writable: true,
    })
  }
  if (required.length > 0) compiled.required = required
  return compiled
}

function compileValue(input, path, allowRequired) {
  const authorKeys = allowRequired ? [...ANNOTATION_KEYS, 'required'] : [...ANNOTATION_KEYS]
  if (!isRecord(input)) throw authorError(`${path} must be a value schema object`)
  const node = {}
  const assertKeys = (allowed) => {
    for (const key of Object.keys(input)) {
      if (!allowed.includes(key)) throw authorError(`${path}.${key} is not supported by the value schema DSL`)
    }
  }
  if (Object.hasOwn(input, 'oneOf')) {
    assertKeys([...authorKeys, 'oneOf'])
    if (!Array.isArray(input.oneOf) || input.oneOf.length < 2) {
      throw authorError(`${path}.oneOf must be an array of at least two value schemas`)
    }
    copyAnnotations(input, node)
    node.oneOf = input.oneOf.map((branch, index) => compileValue(branch, `${path}.oneOf[${index}]`, false))
    return node
  }
  switch (input.type) {
    case 'json':
      assertKeys([...authorKeys, 'type'])
      copyAnnotations(input, node)
      return node
    case 'object': {
      assertKeys([...authorKeys, 'type', 'properties', 'additionalProperties'])
      if (typeof input.additionalProperties !== 'boolean') {
        throw authorError(`${path}.additionalProperties must be explicitly true or false`)
      }
      node.type = 'object'
      copyAnnotations(input, node)
      node.additionalProperties = input.additionalProperties
      if (Object.hasOwn(input, 'properties')) {
        const compiled = compilePropertyMap(input.properties, `${path}.properties`)
        node.properties = compiled.properties
        if (compiled.required) node.required = compiled.required
      }
      return node
    }
    case 'array':
      assertKeys([...authorKeys, 'type', 'items'])
      node.type = 'array'
      copyAnnotations(input, node)
      if (Object.hasOwn(input, 'items')) node.items = compileValue(input.items, `${path}.items`, false)
      return node
    case 'string':
    case 'number':
    case 'integer':
    case 'boolean':
    case 'null':
      assertKeys([...authorKeys, 'type', 'enum', 'const'])
      node.type = input.type
      copyAnnotations(input, node)
      if (Object.hasOwn(input, 'enum')) {
        if (!Array.isArray(input.enum) || input.enum.length === 0) {
          throw authorError(`${path}.enum must be a non-empty array of scalar values`)
        }
        node.enum = [...input.enum]
      }
      if (Object.hasOwn(input, 'const')) node.const = input.const
      return node
    default:
      throw authorError(`${path}.type must be string/number/integer/boolean/null/array/object/json, or use oneOf`)
  }
}

/** Lightweight mirror of `validateJsonSchemaValue` for the compiled subset. */
export function validateArgs(schema, value, path = 'value') {
  return checkValue(schema, value, path)
}

function checkValue(schema, value, path) {
  const violations = []
  if (Object.hasOwn(schema, 'oneOf')) {
    const matches = schema.oneOf.filter(branch => checkValue(branch, value, path).length === 0)
    if (matches.length !== 1) violations.push(`"${path}" must match exactly one oneOf branch (matched ${matches.length})`)
    return violations
  }
  const type = schema.type
  if (type === undefined) return violations
  switch (type) {
    case 'object': {
      if (!isRecord(value)) return [`"${path}" must be an object`]
      const properties = schema.properties ?? {}
      for (const key of schema.required ?? []) {
        if (!Object.hasOwn(value, key)) violations.push(`"${path}.${key}" is required`)
      }
      for (const [key, property] of Object.entries(value)) {
        if (Object.hasOwn(properties, key)) {
          violations.push(...checkValue(properties[key], property, `${path}.${key}`))
        } else if (schema.additionalProperties === false) {
          violations.push(`"${path}.${key}" is not allowed`)
        }
      }
      return violations
    }
    case 'array':
      if (!Array.isArray(value)) return [`"${path}" must be an array`]
      if (schema.items !== undefined) {
        value.forEach((item, index) => violations.push(...checkValue(schema.items, item, `${path}[${index}]`)))
      }
      return violations
    case 'string':
      if (typeof value !== 'string') return [`"${path}" must be a string`]
      break
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) return [`"${path}" must be a number`]
      break
    case 'integer':
      if (typeof value !== 'number' || !Number.isInteger(value)) return [`"${path}" must be an integer`]
      break
    case 'boolean':
      if (typeof value !== 'boolean') return [`"${path}" must be a boolean`]
      break
    case 'null':
      if (value !== null) return [`"${path}" must be null`]
      break
    default:
      return [`"${path}" uses unsupported schema type ${String(type)}`]
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    violations.push(`"${path}" must be one of ${schema.enum.join('/')}`)
  }
  if (Object.hasOwn(schema, 'const') && value !== schema.const) {
    violations.push(`"${path}" must equal ${JSON.stringify(schema.const)}`)
  }
  return violations
}

class ToolArgsError extends Error {
  constructor(violations) {
    super(`invalid arguments: ${violations.join('; ')}`)
    this.name = 'ToolArgsError'
    this.code = 'INVALID_ARGS'
    this.violations = violations
  }
}

/**
 * Build a registry-ready tool definition from the author-facing DSL.
 * @param {object} options
 * @returns {object}
 */
export function defineTool(options) {
  if (options.timeoutMs !== undefined && (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)) {
    throw new Error(`defineTool(${options.name}): timeoutMs must be a positive finite number`)
  }
  const compiled = compilePropertyMap(options.parameters ?? {}, 'parameters')
  const parameters = { type: 'object', properties: compiled.properties }
  if (compiled.required) parameters.required = compiled.required
  const outputSchema = compileValue(options.output.schema, 'schema', false)
  const userPresentCall = options.presentCall
  const userPresentResult = options.presentResult
  const userProjectContent = options.projectContent
  const userFinalizeContent = options.finalizeContent
  const userPresentationMeta = options.output.presentationMeta
  const tool = {
    name: options.name,
    description: options.description,
    parameters,
    output: {
      schema: outputSchema,
      render: (args, value) => options.output.render(args, value),
      ...(userPresentationMeta !== undefined
        ? { presentationMeta: (args, value) => userPresentationMeta(args, value) }
        : {}),
    },
    ...(options.deferLoading === true ? { deferLoading: options.deferLoading } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.guidance !== undefined ? { guidance: options.guidance } : {}),
    ...(options.host !== undefined ? { host: options.host } : {}),
    async execute(args, exec) {
      const violations = validateArgs(parameters, args)
      if (violations.length > 0) throw new ToolArgsError(violations)
      return options.execute(args, exec)
    },
  }
  if (userProjectContent) tool.projectContent = (exec, result) => userProjectContent(exec, result)
  if (userFinalizeContent) tool.finalizeContent = (exec, result) => userFinalizeContent(exec, result)
  if (userPresentCall) {
    tool.presentCall = (args) => validateArgs(parameters, args).length > 0 ? undefined : userPresentCall(args)
  }
  if (userPresentResult) {
    tool.presentResult = (args, result) => validateArgs(parameters, args).length > 0 ? undefined : userPresentResult(args, result)
  }
  if (options.isConcurrencySafe) {
    tool.isConcurrencySafe = (args) => validateArgs(parameters, args).length > 0 ? false : options.isConcurrencySafe(args)
  }
  return tool
}
