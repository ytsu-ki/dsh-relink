// Tool definition helper for the DSH 0.3.x tool registry: strict argument shape,
// cancellation check, JSON text rendering and `host: 'independent'` so the plugin enforces
// its own explicit fail-closed remote-host check rather than failing opaquely before dispatch.

export const string = description => ({ type: 'string', description })
export const object = (properties, required) => ({ type: 'object', additionalProperties: false, properties, required })

export function tool(name, description, properties, required, execute, concurrency = false) {
  return {
    name, description, parameters: object(properties, required),
    host: 'independent',
    output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    isConcurrencySafe: () => concurrency,
    async execute(args, exec) {
      if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Arguments must be an object')
      if (Object.keys(args).some(key => !Object.hasOwn(properties, key)) || required.some(key => !Object.hasOwn(args, key))) throw new Error('Missing or unknown tool arguments')
      exec.signal.throwIfAborted()
      return execute(args, exec)
    },
  }
}
