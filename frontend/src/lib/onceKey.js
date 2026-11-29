import { useRef } from "react";

/**
 * One key per money action, so the server records it once however many times
 * the request is sent (a second tap, or pressing again after a slow or lost
 * answer). See server._recorded_once.
 *
 *   const once = useOnceKeys();
 *   await api.post(url, { ...body, idempotency_key: once.key("sell-packs") });
 *   once.done("sell-packs");          // after success: the next sale gets a new key
 *
 * The key is kept across a failed attempt on purpose: if the first request
 * really did go through and only the answer was lost, the retry gets that
 * first answer back instead of making a second sale.
 */
export function newOnceKey() {
  if (typeof crypto !== "undefined" && crypto.randomUUID) return crypto.randomUUID();
  return `${Date.now()}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
}

export function useOnceKeys() {
  const keys = useRef({});
  const api = useRef({
    key: (name = "default") => { keys.current[name] = keys.current[name] || newOnceKey(); return keys.current[name]; },
    done: (name = "default") => { delete keys.current[name]; },
  });
  return api.current;
}
