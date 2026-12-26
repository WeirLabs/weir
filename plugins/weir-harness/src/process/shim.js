import { dirname, join as nodeJoin } from 'node:path'

// ─── Stage 2 of 3: launch shape — win32 shim unwrapping machinery, moved verbatim from manager.js (the doc comments below are incident archives; do not rewrite). ───

/**
 * An interpreter invocation inside a generated `.cmd` shim: the last line that
 * forwards its arguments with `%*`. The generators this integration targets —
 * npm's bin linker (both its older `"%_prog%"` template and its own
 * `"%NODE_EXE%" "%NPM_CLI_JS%"` shim) and corepack's `%~dp0` template — put the
 * target immediately before `%*`. npm also writes the LITERAL two characters
 * `\"` around its tokens, which is why a quote-shaped match silently missed that
 * family and dropped it to the shell fallback; the shape is therefore located by
 * this marker and tokenized positionally (see `lastShimInvocation`).
 *
 * Do NOT reintroduce an extension requirement on the target here: npm emits
 * extensionless targets for packages whose bin script is spelled that way
 * (`…\typescript\bin\tsc`, `…\vscode-langservers-extracted\bin\vscode-json-language-server`).
 */
const SHIM_FORWARD = /%\*\s*$/

/**
 * A shim is only safe to hand to a shell if NEITHER the shim path NOR any
 * argument can be re-parsed by cmd. `cmd.exe /c` re-reads its command line, and
 * more than two quotes (a spaced path plus a spaced argument) or a metacharacter
 * inside the quoted text makes it strip the quotes — which is how
 * `C:\Program Files\nodejs\npm.cmd --prefix "C:\Users\John Smith\…"` dies with
 * `'C:\Program' is not recognized`. So the shell path fails closed instead.
 */
export const CMD_UNSAFE = /[\s&<>()@^|"%]/

/**
 * Expand the shim's own directory spellings (`%~dp0`, `%dp0%`) to that
 * directory. cmd's `%~dp0` carries a trailing separator and `%dp0%` does not,
 * so the separator is taken from what FOLLOWS the token — testing the fragment
 * as a whole gets this wrong whenever a later backslash appears
 * (`%~dp0\node_modules\…`).
 */
function expandDp0(fragment, shimDirectory) {
  // two spellings, matched explicitly: `%~?dp0%?` would read `%dp0%` as `%d` + `p0%`
  return fragment.replace(/%~dp0([\\/]?)|%dp0%([\\/]?)/gi, (_whole, tildeSep, plainSep) => {
    const separator = tildeSep || plainSep
    return separator ? `${shimDirectory}${separator}` : shimDirectory
  })
}

/** Resolve a shim path fragment against the shim's directory (absolute ones pass through). */
function resolveShimPath(fragment, shimDirectory, join) {
  const raw = expandDp0(fragment, shimDirectory)
  if (/^[A-Za-z]:[\\/]/.test(raw) || /^[\\/]{2}/.test(raw)) return raw
  return join(shimDirectory, raw.replace(/^[\\/]+/, ''))
}

/**
 * The best value a shim assigns to a variable. A generated shim assigns the same
 * name more than once (npm does: `NPM_CLI_JS` is set to its own path, to a
 * `FOR`-loop artifact `%%F\…`, and back through a variable), and only some of
 * those are resolvable at LAUNCH. So candidates are ranked: a literal path
 * beats a chain through another variable, and a `%%`-prefixed value — an
 * unexpanded FOR-loop variable — is never usable.
 */
function bestShimValue(name, text) {
  const pattern = new RegExp(`SET\\s+"?%?${name}%?=([^"\\r\\n]+)`, 'gi')
  const candidates = [...text.matchAll(pattern)]
    .map((match) => match[1].trim())
    .filter((value) => value.length > 0 && !value.includes('%%'))
  if (candidates.length === 0) return undefined
  const literal = candidates.find((value) => value.includes('%~dp0') || /^[A-Za-z]:[\\/]/.test(value))
  return literal ?? candidates[0]
}

/**
 * Expand the `%VAR%` / `%~dp0` spellings the shim itself defines. npm's own
 * shim chains them (`NPM_CLI_JS=%NPM_PREFIX_NPM_CLI_JS%`, which is built from
 * `%~dp0`), so the substitution iterates to a fixed point; an unresolvable token
 * stays literal and the caller treats the shim as not understood.
 */
function expandShimToken(token, text, shimDirectory, join) {
  let out = token
  for (let pass = 0; pass < 6; pass++) {
    if (out.length > 8192 || (out.match(/%/g)?.length ?? 0) > 64) throw new Error('Shim expansion limit')
    const before = out
    // A shim directory arrives either way round: literal in the invocation
    // (`%~dp0\node_modules\…`) or via a variable the substitution just pulled in
    // (`NPM_CLI_JS=%~dp0\node_modules\…`), so both passes run per iteration.
    out = expandDp0(out, shimDirectory).replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (whole, name) => {
      if (name.length > 128) throw new Error('Shim variable limit')
      const value = bestShimValue(name, text)
      return value ?? whole
    })
    if (out === before) break
  }
  if (out.length > 8192) throw new Error('Shim expansion limit')
  return out
}

/**
 * How a shim's forward line is read — shared by `tokenizeShimLine` and
 * `lastShimInvocation` right below.
 *
 * Quotes cannot simply be replaced by spaces: a quoted path may CONTAIN a space
 * (`"C:\Program Files\node.exe"`), and flattening it would split one token into
 * two and shift the positional rule. npm's literal two-character spelling `\"`
 * counts as a quote as well, while a LONE backslash is a path separator that
 * must survive for the variable pass.
 *
 * The target is the token immediately before `%*`, which is where the generators
 * this integration targets put it (`"%NODE_EXE%" "%NPM_CLI_JS%" %*`,
 * `"%~dp0\node.exe" "%~dp0\…\pnpm.js" %*`, `"%_prog%" "%dp0%\…\cli.mjs" %*`).
 * It is NOT identified by extension: npm's bin linker emits extensionless
 * targets for any package whose bin script is spelled that way, so `…\bin\tsc`
 * and `…\bin\vscode-json-language-server` are ordinary targets here.
 *
 * Known limit: corepack's generator can emit `${progArgs}%*`, which puts a flag
 * where the target is expected. No catalog server is corepack-installed today,
 * and that mis-read fails closed — the token resolves to nothing, so the shim is
 * refused or falls back instead of launching the wrong thing.
 */
function tokenizeShimLine(line) {
  const tokens = []
  let current = ''
  /** @type {string | null} */
  let quote = null
  let escaped = false
  for (const character of line) {
    if (escaped) {
      if (character === '"') current += '"'
      else current += `\\${character}`
      escaped = false
      continue
    }
    if (quote) {
      if (character === quote) quote = null
      else current += character
      continue
    }
    if (character === '"') {
      quote = '"'
      continue
    }
    if (character === '\\') {
      escaped = true
      continue
    }
    if (/\s/.test(character)) {
      if (current.length > 0) tokens.push(current)
      current = ''
      continue
    }
    current += character
  }
  if (escaped) current += '\\'
  if (current.length > 0) tokens.push(current)
  return tokens
}

/**
 * The last `%*` forward in a shim, as `{ program, target }`: the two tokens
 * immediately before the trailing `%*`.
 */
function lastShimInvocation(text) {
  if (typeof text !== 'string') return null
  const lines = text.split(/\r?\n/).filter((line) => SHIM_FORWARD.test(line))
  const line = lines.at(-1)
  if (!line) return null
  const tokens = tokenizeShimLine(line)
  if (tokens.length < 3) return null
  return { program: tokens[tokens.length - 3], target: tokens[tokens.length - 2] }
}

export function unwrap(command, text, existsFile, options = {}) {
  if (Buffer.byteLength(text) > 65536) throw new Error('Shim limit')
  const binaryPath = options.binaryPath ?? process.execPath
  const join = options.join ?? nodeJoin
  // `dirname` is host-shaped on POSIX and drive-shaped on Windows, so it is a
  // seam beside `join`: the win32 shim corpus drives BOTH to read a Windows
  // command string identically on either host.
  const dirnameOf = options.dirname ?? dirname
  const shimDirectory = dirnameOf(command)
  // the LAST line that forwards to a script is the real invocation
  // (`endLocal & goto #_undefined_# …`); earlier lines are shim plumbing
  const invocation = lastShimInvocation(text)
  if (invocation) {
    const program = expandShimToken(invocation.program, text, shimDirectory, join)
    // the expansion already produced an absolute path (`%~dp0` is expanded to
    // the shim directory), so only stray separators are collapsed here
    const target = expandShimToken(invocation.target, text, shimDirectory, join).replace(/([^:\\/])[\\/]{2,}/g, '$1\\')
    // The shim picks its interpreter at run time: one beside the shim when npm
    // shipped it, else the bare `node` it resolves through cmd's PATH — which
    // the declared child environment does not carry. So the running Node (or a
    // local one) stands in: it is finally just "run this script with node".
    // `%_prog%` is the older npm template's own variable for exactly that
    // choice, and it is NOT a path: expanding it would have to know whether
    // `<shim>\node.exe` exists, which is the same question answered here.
    const programIsNode = /^(?:node|node\.exe|%_prog%)$/i.test(program) || /node\.exe$/i.test(program)
    let interpreter = null
    if (programIsNode) {
      const localNode = join(shimDirectory, 'node.exe')
      interpreter = existsFile(localNode) ? localNode : binaryPath
    } else {
      const resolved = resolveShimPath(program, shimDirectory, join)
      interpreter = existsFile(resolved) ? resolved : null
    }
    // an unresolvable token means the shim shape is not one we understand
    const usable = interpreter && existsFile(target)
    if (usable) return [interpreter, target]
  }
  return null
}
