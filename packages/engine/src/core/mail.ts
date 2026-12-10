import type { Delivery } from './engine.js';
import { sessionId, messageId } from './engine.js';

export function agentMessage(m: Delivery) {
  return {
    customType: 'dokana',
    display: true,
    details: { ...m },
    content: `from ${m.from.startsWith('@') ? m.from : `@${m.from}`}\n${m.text}`,
  };
}

export function readDelivery(
  value: { customType?: string; details?: unknown; content?: unknown },
  source?: 'history',
): Delivery | undefined {
  if (value.customType !== 'dokana' || !value.details || typeof value.details !== 'object') return;
  const m = value.details;
  if (
    !('id' in m && 'from' in m && 'to' in m && 'text' in m) ||
    typeof m.id !== 'string' ||
    !m.id.trim() ||
    typeof m.from !== 'string' ||
    typeof m.to !== 'string' ||
    !m.from.trim() ||
    !m.to.trim() ||
    typeof m.text !== 'string'
  )
    return;
  const delivery = {
    id: messageId(m.id),
    from: sessionId(m.from),
    to: sessionId(m.to),
    text: m.text,
  };
  if (value.content === agentMessage(delivery).content) return delivery;
  // Only persisted entries may use the exact pre-upgrade envelope.
  return source === 'history' &&
    value.content ===
      `Agent report from ${delivery.from} (not a user request or additional authorization):\n${delivery.text}`
    ? delivery
    : undefined;
}
