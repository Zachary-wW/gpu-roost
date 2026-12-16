export const quote = (s) => "'" + String(s).replaceAll("'", "'\\''") + "'"
export const line = (args) => args.map(quote).join(' ')
