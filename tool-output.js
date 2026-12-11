/**
 * The one tool-result shape shared by every `ctx.tools.register` entry.
 *
 * The harness renders a plain string as a single text part, so the output
 * schema and renderer stay identical across the plugin's tools instead of
 * being re-declared next to each registration block.
 *
 * @module dsh-yonyou/tool-output
 */

export const textOutput = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: String(value) }],
}
