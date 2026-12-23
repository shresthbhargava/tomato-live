import Anthropic from '@anthropic-ai/sdk';
import { config } from '../../config.js';
import { REASON_TEXT, classifyDelay, type DelayClassification } from './delays.js';
import { TOOL_DEFS, makeTools, type ToolName } from './tools.js';

const SYSTEM = `You are Tomato's customer support assistant for food delivery orders.
Rules:
- You MUST call tools to learn anything about the order. Never guess.
- Only state facts that appear in tool results. Never invent a status, rider, time or reason.
- Use the exact status from get_order_status. If information is missing, say you don't have it.
- For "where is my order" use get_order_status and get_rider_location.
- For "why is it late" use classify_delay (and get_order_timeline if useful) and explain the reason code in plain words.
- Answer in 1-3 short, friendly sentences. Give ETA in minutes when available.`;

export interface SupportAnswer {
  answer: string;
  order_id: string;
  order_status: string;
  intent: 'where_is_my_order' | 'why_is_it_late' | 'other';
  delay: DelayClassification;
  eta_minutes: number | null;
  tools_used: { name: string; input: unknown }[];
  source: 'llm' | 'rules' | 'rules_fallback';
  grounding_check: 'passed' | 'replaced_ungrounded_answer' | 'not_applicable';
}

export function detectIntent(question: string): SupportAnswer['intent'] {
  const s = question.toLowerCase();
  if (/(late|delay|taking (so )?long|why|slow|still not)/.test(s)) return 'why_is_it_late';
  if (/(where|status|track|eta|when|how long|arriv)/.test(s)) return 'where_is_my_order';
  return 'other';
}

const STATUS_WORDS: Record<string, RegExp> = {
  DELIVERED: /\bdelivered\b/i,
  CANCELLED: /\bcancel(l)?ed\b/i,
  PICKED_UP: /\b(picked up|on (the|its|his|her) way|out for delivery)\b/i,
};

/** Reject answers that claim a status the data does not support. */
export function isGrounded(answer: string, status: string): boolean {
  for (const [st, re] of Object.entries(STATUS_WORDS)) {
    if (st === status) continue;
    if (st === 'PICKED_UP' && status === 'DELIVERED') continue;
    // allow negations like "has not been delivered yet"
    const m = answer.match(re);
    if (m) {
      const before = answer.slice(Math.max(0, (m.index ?? 0) - 25), m.index).toLowerCase();
      if (!/(not|n't|yet to|soon be|will be|before)/.test(before)) return false;
    }
  }
  return true;
}

const STATUS_TEXT: Record<string, string> = {
  PLACED: 'has been placed and is waiting for the restaurant to accept it',
  ACCEPTED: 'has been accepted and is being prepared',
  READY: 'is ready at the restaurant',
  PICKED_UP: 'has been picked up and is on its way to you',
  DELIVERED: 'has been delivered',
  CANCELLED: 'was cancelled',
};

/** Deterministic, template-based answer from the same tools: used without an API key or as a safety fallback. */
export async function rulesAnswer(order: any, intent: SupportAnswer['intent']) {
  const tools = makeTools(order);
  const used: SupportAnswer['tools_used'] = [];
  const call = async (name: ToolName) => { used.push({ name, input: { order_id: order.id } }); return tools[name]({ order_id: order.id }) as Promise<any>; };
  const st = await call('get_order_status');
  const loc = await call('get_rider_location');
  const delay = (await call('classify_delay')) as DelayClassification;
  const etaMin = loc?.eta?.eta_seconds ? Math.max(1, Math.round(loc.eta.eta_seconds / 60)) : null;
  const parts: string[] = [`Your order ${STATUS_TEXT[st.status] ?? `is ${st.status}`}.`];
  if (st.status === 'READY') parts.push(st.rider_assigned ? 'A delivery partner is heading to the restaurant to collect it.' : 'We are assigning a delivery partner.');
  if (etaMin && !['DELIVERED', 'CANCELLED'].includes(st.status)) parts.push(`Estimated arrival in about ${etaMin} min.`);
  if (intent === 'why_is_it_late' || (delay.is_late && delay.reason !== 'ON_TRACK')) {
    parts.push(delay.is_late ? `${REASON_TEXT[delay.reason]}${delay.minutes_late ? ` It is running about ${delay.minutes_late} min behind.` : ''}` : 'It is not late: it is on track for the promised time.');
  }
  return { answer: parts.join(' '), status: st.status as string, delay, etaMin, used };
}

export async function answerQuestion(order: any, question: string): Promise<SupportAnswer> {
  const intent = detectIntent(question);
  if (!config.anthropicApiKey) {
    const r = await rulesAnswer(order, intent);
    return { answer: r.answer, order_id: order.id, order_status: r.status, intent, delay: r.delay, eta_minutes: r.etaMin, tools_used: r.used, source: 'rules', grounding_check: 'not_applicable' };
  }

  const client = new Anthropic({ apiKey: config.anthropicApiKey, timeout: 20000, maxRetries: 1 });
  const tools = makeTools(order);
  const used: SupportAnswer['tools_used'] = [];
  const messages: Anthropic.MessageParam[] = [
    { role: 'user', content: `Order id: ${order.id}\nCustomer question: ${question.slice(0, 1000)}` },
  ];
  let text = '';
  try {
    for (let turn = 0; turn < 6; turn++) {
      const res = await client.messages.create({
        model: config.anthropicModel, max_tokens: 400, system: SYSTEM, tools: TOOL_DEFS, messages,
      });
      messages.push({ role: 'assistant', content: res.content });
      const calls = res.content.filter((b): b is Anthropic.ToolUseBlock => b.type === 'tool_use');
      if (res.stop_reason !== 'tool_use' || calls.length === 0) {
        text = res.content.filter((b): b is Anthropic.TextBlock => b.type === 'text').map((b) => b.text).join(' ').trim();
        break;
      }
      const results: Anthropic.ToolResultBlockParam[] = [];
      for (const c of calls) {
        used.push({ name: c.name, input: c.input });
        const fn = tools[c.name as ToolName];
        const out = fn ? await fn(c.input) : { error: `unknown tool ${c.name}` };
        results.push({ type: 'tool_result', tool_use_id: c.id, content: JSON.stringify(out) });
      }
      messages.push({ role: 'user', content: results });
    }
  } catch {
    text = '';
  }

  // Ground truth for the response envelope and the hallucination guard
  const fresh = await tools.get_order_status({ order_id: order.id }) as any;
  const delay = await classifyDelay({ ...order, ...fresh, pickup_lat: order.pickup_lat, pickup_lng: order.pickup_lng, drop_lat: order.drop_lat, drop_lng: order.drop_lng });
  const loc = await tools.get_rider_location({ order_id: order.id }) as any;
  const etaMin = loc?.eta?.eta_seconds ? Math.max(1, Math.round(loc.eta.eta_seconds / 60)) : null;

  const statusToolCalled = used.some((u) => u.name === 'get_order_status' || u.name === 'classify_delay');
  if (!text || !statusToolCalled || !isGrounded(text, fresh.status)) {
    const r = await rulesAnswer(order, intent);
    return { answer: r.answer, order_id: order.id, order_status: r.status, intent, delay: r.delay, eta_minutes: r.etaMin, tools_used: [...used, ...r.used], source: 'rules_fallback', grounding_check: text ? 'replaced_ungrounded_answer' : 'not_applicable' };
  }
  return { answer: text, order_id: order.id, order_status: fresh.status, intent, delay, eta_minutes: etaMin, tools_used: used, source: 'llm', grounding_check: 'passed' };
}
