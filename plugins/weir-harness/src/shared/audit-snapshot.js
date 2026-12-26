// Copy only plain data. Bound the traversal *before* stringify; do not invoke
// toJSON, getters or user iterators. Repeated references spend the same budget.
export function auditSnapshot(input, budget = { nodes: 4096, units: 256 * 1024 }) {
  function copy(value, depth) {
    if (--budget.nodes < 0 || depth > 24) throw new Error('OVERSIZE')
    if (value == null || typeof value === 'boolean') return value
    if (typeof value === 'string') {
      if ((budget.units -= value.length) < 0) throw new Error('OVERSIZE')
      return value
    }
    if (typeof value === 'number') return Number.isFinite(value) ? value : null
    if (typeof value !== 'object') throw new Error('INVALID')
    const array = Array.isArray(value)
    if (array && value.length > budget.nodes) throw new Error('OVERSIZE')
    if (!array && ![null, Object.prototype].includes(Object.getPrototypeOf(value))) throw new Error('INVALID')
    const result = array ? new Array(value.length) : Object.create(null)
    for (const key in value) {
      if ((budget.units -= key.length) < 0) throw new Error('OVERSIZE')
      const field = Object.getOwnPropertyDescriptor(value, key)
      if (!field || !Object.hasOwn(field, 'value')) throw new Error('INVALID')
      const item = copy(field.value, depth + 1)
      if (item !== undefined) result[key] = item
    }
    return result
  }
  return copy(input, 0)
}
