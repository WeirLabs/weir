import { probeOperation, probeResult } from './probe-contract.js'
import { boardOperation, boardResult } from './board-contract.js'
import { cpuOperation, cpuResult } from './cpu-contract.js'
import { tasteOperation, tasteResult } from './taste-contract.js'

export function operation(op, input) {
  return probeOperation(op, input) ?? boardOperation(op, input) ?? cpuOperation(op, input) ?? tasteOperation(op, input)
}

export function validResult({ op, input }, value) {
  return probeResult(op, value) || boardResult(op, value, input) || cpuResult(op, value) || tasteResult(op, value, input)
}
