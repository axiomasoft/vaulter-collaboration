import type { HubProjectionOptions } from './index.js'

export interface CliOptions extends HubProjectionOptions {
  out?: (text: string) => void
  err?: (text: string) => void
}

export const DEFAULT_DEADLINE_SECONDS: 60
export const USAGE: string
export function parseArguments(argv: readonly string[]):
  | { command: 'serve' }
  | { command: 'compact', deadlineSeconds: number }
  | { command: 'help' }
export function compactPending(options: Required<Pick<CliOptions, 'out' | 'err'>> & HubProjectionOptions & {
  deadlineSeconds: number
  conf?: object
  workerOptions?: object
}): Promise<0 | 1 | 2>
export function main(argv: readonly string[], options?: CliOptions): Promise<0 | 1 | 2 | null>
