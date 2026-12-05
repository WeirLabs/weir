import { overlayConfig } from '../shared/runtime-messages.js'
import { TasteBroker } from './broker.js'
import { createTasteAudit } from './audit.js'

export function tasteBrokerConfig(ctx) {
  const section = overlayConfig(ctx, 'taste', {}, {})
  return Object.fromEntries(Object.entries(section).map(([key, value]) => [`taste${key[0].toUpperCase()}${key.slice(1)}`, value]))
}

export function apply(ctx) {
  const broker = new TasteBroker({
    profileContext: ctx.get('profileContext'), config: () => tasteBrokerConfig(ctx),
    agents: ctx.get('agents'), sessionQuery: ctx.get('sessionQuery'), llm: ctx.get('llm'), audit: createTasteAudit(ctx),
    onNotify: notification => ctx.emit('weir/taste/notify', notification),
  })
  ctx.reflect.provide('weirTasteBroker', broker)
  ctx.effect(() => () => broker.close())
  return broker
}

export const name = 'weir-taste-broker'
export const inject = ['agents', 'llm', 'sessionQuery', 'fs']
