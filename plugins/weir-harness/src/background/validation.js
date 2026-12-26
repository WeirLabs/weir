import { isAbsolute, normalize, parse } from 'node:path'

export function validRoot(root) {
  return typeof root === 'string' && root.length <= 4096 && isAbsolute(root) &&
    !root.includes('\0') && normalize(root) === root && parse(root).root !== root
}

export function ownData(input, key) {
  const desc = Object.getOwnPropertyDescriptor(input, key)
  return desc?.enumerable && Object.hasOwn(desc, 'value')
}

export function exact(input, keys) {
  return input && Object.getPrototypeOf(input) === Object.prototype &&
    Object.keys(input).length === keys.length && keys.every(key => ownData(input, key))
}

export function validProfile(home, name) {
  return validRoot(home) && typeof name === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(name)
}
