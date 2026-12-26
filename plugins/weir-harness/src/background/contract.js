import { probeOperation, probeResult } from './probe-contract.js'
import { cpuOperation, cpuResult } from './cpu-contract.js'
import { tasteOperation, tasteResult } from './taste-contract.js'

export function operation(op, input) {
  return probeOperation(op, input) ?? cpuOperation(op, input) ?? tasteOperation(op, input)
}

export function validResult({ op, input }, value) {
  return probeResult(op, value) || cpuResult(op, value) || tasteResult(op, value, input)
}
