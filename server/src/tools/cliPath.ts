import path from 'node:path'

/**
 * A path given on the command line, resolved from the folder the command was
 * typed in. `npm run <tool> -w server` runs the tool inside server/, so a
 * relative path would otherwise be read from there; npm keeps the original
 * folder in INIT_CWD.
 */
export const cliPath = (p: string): string => path.resolve(process.env.INIT_CWD ?? process.cwd(), p)
