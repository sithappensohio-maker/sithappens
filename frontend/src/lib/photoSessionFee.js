// A photography session's fee, as the booking screens show it.
//
// The server decides what is charged (backend/domains/photography/fee.py). This
// is the same rule (service_fields.fee_for) so the price can be shown while
// pets are being picked: the base price covers `included_pets`, and each pet
// after that adds `extra_pet_fee`. A service only has a `session_fee` block
// when its sessions are paid this way; one without it is priced and paid at
// check-out, as it always was.

export const isFeeSession = (service) => !!(service && service.session_fee);

export function sessionFeeFor(service, pets) {
  const fee = service?.session_fee;
  if (!fee) return null;
  const extraPets = Math.max(0, Number(pets || 1) - Number(fee.included_pets || 1));
  return Math.round((Number(fee.base_price || 0) + extraPets * Number(fee.extra_pet_fee || 0)) * 100) / 100;
}

export const maxPetsFor = (service) => Math.max(1, Number(service?.session_fee?.max_pets || 1));

export const paysOnline = (service) => service?.session_fee?.pay_when === "online";

export const money = (n) => `$${Number(n || 0).toFixed(2)}`;

/** "$50.00" or, when more pets cost more, "$50.00 · +$15.00 each extra pet". */
export function feeSummary(service) {
  const fee = service?.session_fee;
  if (!fee) return "";
  const extra = Number(fee.extra_pet_fee || 0);
  const more = maxPetsFor(service) > Number(fee.included_pets || 1) && extra > 0;
  return more ? `${money(fee.base_price)} · +${money(extra)} each extra pet` : money(fee.base_price);
}

// Coming back from the card page. The Shop's return address is the same for
// everything paid there, so the booking screen leaves a note of which session
// was being paid for; the Photography page reads it and shows how it went.
const RETURN_KEY = "sh_photo_session_return";

export function rememberSessionBeingPaid(bookingId) {
  try { window.sessionStorage.setItem(RETURN_KEY, String(bookingId || "")); } catch { /* private mode: the Shop's own banner still shows */ }
}

export function sessionBeingPaid() {
  try { return window.sessionStorage.getItem(RETURN_KEY) || ""; } catch { return ""; }
}

export function forgetSessionBeingPaid() {
  try { window.sessionStorage.removeItem(RETURN_KEY); } catch { /* nothing to forget */ }
}
